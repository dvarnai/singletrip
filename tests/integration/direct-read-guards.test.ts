import { eq } from "drizzle-orm";
import { numeric, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { Kysely, PostgresDialect } from "kysely";
import {
  CoalescingRepository,
  generateUuidV7,
  GuardRejectedError,
  UnsupportedCapabilityError,
} from "singletrip";
import { createDrizzlePgSession, withDrizzle } from "singletrip/drizzle";
import { createPgSession, pgSql } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const members = pgTable("members", { id: uuid("id").primaryKey() });
const books = pgTable("books", {
  id: uuid("id").primaryKey(),
  title: text("title").notNull(),
  price: numeric("price", { precision: 18, scale: 2 }).notNull(),
});
const actor = generateUuidV7();
const missing = generateUuidV7();
const first = { id: generateUuidV7(), title: "A", price: "9007199254740993.25" };
const second = { id: generateUuidV7(), title: "B", price: "1.50" };
const read = "SELECT id, title, price FROM books WHERE id=$1";
const auth = pgSql`SELECT id FROM members WHERE id=${actor}`;
const rejected = pgSql`SELECT id FROM members WHERE id=${missing}`;

const { requirePool } = usePostgres(`
  CREATE TABLE members (id uuid PRIMARY KEY, divisor int NOT NULL DEFAULT 0);
  CREATE TABLE books (id uuid PRIMARY KEY, title text NOT NULL, price numeric(18,2) NOT NULL);
  CREATE VIEW unreadable AS SELECT 1 / divisor AS n FROM members;
`);

beforeEach(async () => {
  const pool = requirePool();
  await pool.query("TRUNCATE members, books");
  await pool.query("INSERT INTO members (id) VALUES ($1)", [actor]);
  await pool.query("INSERT INTO books VALUES ($1,$2,$3),($4,$5,$6)", [
    first.id,
    first.title,
    first.price,
    second.id,
    second.title,
    second.price,
  ]);
});

function request() {
  const client = new RecordingPgClient(requirePool());
  const session = createPgSession({ client });
  return { client, session, db: session.db };
}

function kysely(session: PgSingleTripSession) {
  return new Kysely<{
    books: typeof books.$inferSelect;
    members: typeof members.$inferSelect;
  }>({
    dialect: new PostgresDialect({ pool: session.db.asPgPool() }),
  });
}

class Books extends CoalescingRepository<
  typeof books.$inferSelect,
  string,
  PgSingleTripSession
> {
  protected override async loadByIds(ids: readonly string[]) {
    const result = await this.session.db.query<typeof books.$inferSelect>(
      "SELECT id, title, price FROM books WHERE id = ANY($1::uuid[])",
      [ids],
    );
    return new Map(result.rows.map((row) => [row.id, row]));
  }
}

function oneTrip(
  client: RecordingPgClient,
  session: Pick<PgSingleTripSession, "metrics">,
  count: number,
  logical = count,
) {
  expect(client.queries).toHaveLength(1);
  expect(session.metrics()).toMatchObject({
    roundTripsUsed: 1,
    logicalStatements: logical,
    statementsExecuted: count,
    deduplicatedStatements: logical - count,
    history: [{ kind: "read-fused", statementCount: count }],
  });
}

async function denied(call: Promise<unknown>, failed: string) {
  const error: unknown = await call.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(GuardRejectedError);
  expect(error).toMatchObject({
    failedGuards: [failed],
    status: failed === "auth:session" ? 401 : 403,
  });
}

describe("Automatic context guards on ordinary pg reads", () => {
  it.each([first.id, missing])("preserves SELECT counts and types for %s", async (id) => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    expect(client.queries).toHaveLength(0);
    const result = await db.query(read, [id]);
    const rows = id === first.id ? [first] : [];
    expect(result).toMatchObject({ command: "SELECT", rowCount: rows.length });
    expect(result.rows).toStrictEqual(rows);
    oneTrip(client, session, 2);
  });

  it.each(["auth:session", "permission:read"])(
    "stops before later checks, read execution and decoding after %s fails",
    async (failed) => {
      const { client, session, db } = request();
      session.addContextGuard(
        "auth:session",
        failed === "auth:session" ? rejected : auth,
      );
      session.addContextGuard(
        "permission:read",
        pgSql`SELECT id FROM books WHERE id=${missing}`,
      );
      session.addContextGuard("unreached", pgSql`SELECT n FROM unreadable WHERE n>0`);
      await Promise.all([
        denied(db.query("SELECT n FROM unreadable"), failed),
        denied(
          db.query({
            text: read,
            values: [first.id],
            types: {
              getTypeParser: () => () => {
                throw new Error("decoded a protected row");
              },
            },
          }),
          failed,
        ),
      ]);
      oneTrip(client, session, 5);
    },
  );

  it("uses a context guard registered after the read and before the flush", async () => {
    const { client, session, db } = request();
    const pending = db.query(read, [first.id]);
    session.addContextGuard("auth:session", rejected);
    await denied(pending, "auth:session");
    oneTrip(client, session, 2);
  });

  it("shares duplicate reads and preserves positional pg type parsers", async () => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    const [plain, duplicate, positional] = await Promise.all([
      db.query(read, [first.id]),
      db.query(read, [first.id]),
      db.query({
        text: "SELECT price AS value, id AS value FROM books WHERE id=$1",
        values: [first.id],
        rowMode: "array",
        types: { getTypeParser: (oid) => (value) => [oid, value] },
      }),
    ]);
    expect(plain.rows).toStrictEqual([first]);
    expect(duplicate.rows).toStrictEqual([first]);
    expect(positional.rows).toStrictEqual([
      [
        [1700, first.price],
        [2950, first.id],
      ],
    ]);
    oneTrip(client, session, 3, 4);
  });

  it("checks guards before joins and aggregates with independent parameters", async () => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    session.addContextGuard(
      "permission:read",
      pgSql`SELECT id FROM books WHERE id=${second.id}`,
    );
    const result = await db.query(
      `SELECT b.title, count(*)::int AS n, now() AS at
       FROM books b JOIN members m ON m.id=$1 WHERE b.id IN ($2,$3)
       GROUP BY b.title ORDER BY b.title DESC`,
      [actor, first.id, second.id],
    );
    expect(result.rows).toMatchObject([
      { title: second.title, n: 1 },
      { title: first.title, n: 1 },
    ]);
    for (const row of result.rows) {
      expect(row.at).toBeInstanceOf(Date);
    }
    oneTrip(client, session, 3);
  });

  it("propagates the view error once the guard passes", async () => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    await expect(db.query("SELECT n FROM unreadable")).rejects.toMatchObject({
      code: "22012",
    });
    oneTrip(client, session, 2);
  });

  it("allows other readers of the same row to use independent type parsers", async () => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    const failure = new Error("custom decoder failed");
    const broken = db.query({
      text: read,
      values: [first.id],
      types: {
        getTypeParser: () => () => {
          throw failure;
        },
      },
    });
    const [result] = await Promise.all([
      db.query(read, [first.id]),
      expect(broken).rejects.toBe(failure),
    ]);
    expect(result.rows).toStrictEqual([first]);
    oneTrip(client, session, 2, 3);
  });

  it("applies the guard once before coalesced primary-key lookups", async () => {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({
      client,
      sessionOptions: {
        schemaMetadata: { books: { tableName: "books", primaryKey: ["id"] } },
      },
    });
    session.addContextGuard("auth:session", auth);
    const [found, named, absent] = await Promise.all([
      session.db.query(read, [first.id]),
      session.db.query("SELECT title AS name FROM books WHERE id=$1", [second.id]),
      session.db.query(read, [missing]),
    ]);
    expect(found.rows).toStrictEqual([first]);
    expect(named.rows).toStrictEqual([{ name: second.title }]);
    expect(absent.rows).toStrictEqual([]);
    expect(client.queries).toHaveLength(1);
    expect(session.metrics()).toMatchObject({
      roundTripsUsed: 1,
      logicalStatements: 4,
      statementsExecuted: 2,
      deduplicatedStatements: 2,
      history: [{ kind: "read-fused", statementCount: 4 }],
    });
  });

  it("rejects an unsupported guard before querying the data", async () => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", pgSql`SELECT id FROM members FOR SHARE`);
    await expect(db.query(read, [first.id])).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it.each([
    "SELECT id FROM books FOR UPDATE",
    "SELECT id FROM books FOR SHARE SKIP LOCKED",
    "WITH all_books AS (SELECT id FROM books) SELECT id FROM all_books",
    "SELECT title FROM books WHERE id=$2",
    "SELECT set_config('application_name','reader',true)",
  ])("rejects unsupported guarded SQL without dispatching %s", async (text) => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    await Promise.all([
      expect(db.query(read, [first.id])).rejects.toBeInstanceOf(
        UnsupportedCapabilityError,
      ),
      expect(db.query(text)).rejects.toBeInstanceOf(UnsupportedCapabilityError),
    ]);
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
  });
});

describe("ORM and repository reads with pending guards", () => {
  it.each([true, false])(
    "applies a Drizzle builder to a direct read, permitted=%s",
    async (allowed) => {
      const client = new RecordingPgClient(requirePool());
      const session = createDrizzlePgSession({ client });
      const { db } = session;
      session.addContextGuard(
        "auth:session",
        db
          .select()
          .from(members)
          .where(eq(members.id, allowed ? actor : missing)),
      );
      const result = db
        .select()
        .from(books)
        .where(eq(books.id, first.id))
        .limit(1)
        .execute();
      if (allowed) {
        expect(await result).toStrictEqual([first]);
      } else {
        await denied(result, "auth:session");
      }
      oneTrip(client, session, 2);
    },
  );

  it.each([true, false])(
    "checks a Kysely builder on a leased connection, permitted=%s",
    async (allowed) => {
      const { client, session } = request();
      const db = kysely(session);
      try {
        session.addContextGuard(
          "permission:read",
          db
            .selectFrom("members")
            .select("id")
            .where("id", "=", allowed ? actor : missing),
        );
        const result = db
          .selectFrom("books")
          .selectAll()
          .where("id", "=", first.id)
          .execute();
        if (allowed) {
          expect(await result).toStrictEqual([first]);
        } else {
          await denied(result, "permission:read");
        }
        oneTrip(client, session, 2);
      } finally {
        await db.destroy();
      }
    },
  );

  it.each([true, false])(
    "shares one guard across pg, Drizzle and Kysely, permitted=%s",
    async (allowed) => {
      const { client, session, db } = request();
      const orm = withDrizzle(session);
      const sql = kysely(session);
      try {
        session.addContextGuard("auth:session", allowed ? auth : rejected);
        const total = db.query("SELECT count(*)::int AS n FROM books");
        const priced = orm.db
          .select()
          .from(books)
          .where(eq(books.id, first.id))
          .execute();
        const named = sql
          .selectFrom("books")
          .select("title")
          .where("id", "=", second.id)
          .execute();
        if (allowed) {
          const [count, price, title] = await Promise.all([total, priced, named]);
          expect(count.rows).toEqual([{ n: 2 }]);
          expect(price).toStrictEqual([first]);
          expect(title).toStrictEqual([{ title: second.title }]);
        } else {
          await Promise.all(
            [total, priced, named].map((call) => denied(call, "auth:session")),
          );
        }
        oneTrip(client, session, 4);
      } finally {
        await sql.destroy();
      }
    },
  );

  it.each([true, false])(
    "gates coalesced UUID keys and concurrent reads together, permitted=%s",
    async (allowed) => {
      const { client, session, db } = request();
      session.addContextGuard("auth:session", allowed ? auth : rejected);
      const repo = new Books(session, "books");
      const many = repo.findByIds([second.id, first.id, missing, first.id]);
      const single = repo.findById(second.id);
      const sibling = db.query("SELECT title FROM books WHERE id=$1", [first.id]);
      if (allowed) {
        const [found, one, raw] = await Promise.all([many, single, sibling]);
        expect(found).toStrictEqual([second, first, first]);
        expect(one).toStrictEqual(second);
        expect(raw.rows).toStrictEqual([{ title: first.title }]);
      } else {
        await Promise.all(
          [many, single, sibling].map((call) => denied(call, "auth:session")),
        );
      }
      expect(session.metrics().coalescedLookups).toBe(4);
      oneTrip(client, session, 3);
    },
  );
});

describe("Scope and lifetime of automatic read guards", () => {
  it("invalidates queued reads when a pending guard is replaced", async () => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", rejected);
    const pending = db.query(read, [first.id]);
    session.addContextGuard("auth:session", auth);
    await expect(pending).rejects.toThrow(/context guards changed/i);
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("rechecks a pending guard on every separately budgeted read", async () => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    expect((await db.query(read, [first.id])).rows).toStrictEqual([first]);
    oneTrip(client, session, 2);
    await requirePool().query("DELETE FROM members");
    const reason = "reload after membership changed";
    await session.withAdditionalBudget(1, reason, () =>
      denied(db.query(read, [first.id]), "auth:session"),
    );
    expect(client.queries).toHaveLength(2);
    expect(session.metrics()).toMatchObject({
      roundTripsUsed: 2,
      statementsExecuted: 4,
      logicalStatements: 4,
      history: [
        { statementCount: 2 },
        { kind: "read-fused", statementCount: 2, allowanceReason: reason },
      ],
    });
  });

  it.each([true, false])("honors eager retainGuardsForFollowUp=%s", async (retain) => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    const reason = "read after verification";
    const outcome = await session.verifyContextGuards({
      retainGuardsForFollowUp: retain,
      load: () => db.query(read, [first.id]),
      followUpBudget: { additionalTrips: 1, reason },
    });
    expect(outcome).toMatchObject({ ok: true, data: { rows: [first] } });
    oneTrip(client, session, 2);
    await requirePool().query("DELETE FROM members");
    const result = db.query(read, [second.id]);
    if (retain) {
      await denied(result, "auth:session");
    } else {
      expect((await result).rows).toStrictEqual([second]);
    }
    expect(client.queries).toHaveLength(2);
    expect(session.metrics().history[1]).toMatchObject({
      kind: retain ? "read-fused" : "read-single",
      statementCount: retain ? 2 : 1,
      allowanceReason: reason,
    });
  });

  it.each(["readWithGuards", "verifyContextGuards"])(
    "preserves explicit %s outcomes without implicit double checks",
    async (method) => {
      const { client, session, db } = request();
      session.addContextGuard("auth:session", rejected);
      const guards = {
        "permission:read": pgSql`SELECT id FROM books WHERE id=${missing}`,
      };
      const load = () => db.query(read, [first.id]);
      const result =
        method === "readWithGuards"
          ? await session.readWithGuards(guards, load)
          : await session.verifyContextGuards({ guards, load });
      expect(result).toStrictEqual({
        ok: false,
        failedGuards: ["auth:session", "permission:read"],
      });
      oneTrip(client, session, 3);
    },
  );
});

describe("Explicit and direct callers sharing one guarded dispatch", () => {
  it.each(["readWithGuards", "verifyContextGuards"])(
    "rejects the direct read and returns a failed %s outcome",
    async (method) => {
      const { client, session, db } = request();
      session.addContextGuard("auth:session", rejected);
      const load = () => db.query("SELECT n FROM unreadable");
      const explicit =
        method === "readWithGuards"
          ? session.readWithGuards({}, load)
          : session.verifyContextGuards({ load });
      const [outcome] = await Promise.all([
        explicit,
        denied(db.query(read, [first.id]), "auth:session"),
      ]);
      expect(outcome).toStrictEqual({ ok: false, failedGuards: ["auth:session"] });
      oneTrip(client, session, 3);
    },
  );

  it("keeps a failed route-only guard local to the explicit outcome", async () => {
    const { client, session, db } = request();
    session.addContextGuard("auth:session", auth);
    const [direct, outcome] = await Promise.all([
      db.query(read, [first.id]),
      session.readWithGuards({ "permission:read": rejected }, () =>
        db.query(read, [second.id]),
      ),
    ]);
    expect(direct.rows).toStrictEqual([first]);
    expect(outcome).toStrictEqual({ ok: false, failedGuards: ["permission:read"] });
    oneTrip(client, session, 4);
  });
});
