import { eq } from "drizzle-orm";
import { integer, numeric, pgTable, uuid } from "drizzle-orm/pg-core";
import { Kysely, PostgresDialect } from "kysely";
import { generateUuidV7 } from "singletrip";
import type { SessionOptions } from "singletrip";
import { createDrizzlePgSession, withDrizzle } from "singletrip/drizzle";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const stock = pgTable("stock", {
  id: uuid("id").primaryKey(),
  units: integer("units").notNull(),
  price: numeric("price", { precision: 18, scale: 2 }).notNull(),
});
const id = generateUuidV7();
const event = generateUuidV7();
const price = "9007199254740993.25";
const read = "SELECT units, price FROM stock WHERE id=$1";
const update = "UPDATE stock SET units=$1 WHERE id=$2 RETURNING units, price";
const insert = "INSERT INTO events (id) VALUES ($1)";
const sessionOptions = { batchIndependentWrites: true, allowPreWriteSnapshotReads: true };
const { requirePool } = usePostgres(`
  CREATE TABLE stock (id uuid PRIMARY KEY, units integer NOT NULL CHECK (units>=0),
                      price numeric(18,2) NOT NULL);
  CREATE TABLE events (id uuid PRIMARY KEY);
`);

beforeEach(async () => {
  await requirePool().query("TRUNCATE stock, events");
  await requirePool().query("INSERT INTO stock VALUES ($1, 7, $2)", [id, price]);
});

function request(options: SessionOptions = sessionOptions) {
  const client = new RecordingPgClient(requirePool());
  const session = createPgSession({ client, sessionOptions: options });
  return { client, session, db: session.db };
}

function kysely(session: PgSingleTripSession) {
  return new Kysely<{ stock: typeof stock.$inferSelect }>({
    dialect: new PostgresDialect({ pool: session.db.asPgPool() }),
  });
}

function oneTrip(
  client: RecordingPgClient,
  session: Pick<PgSingleTripSession, "metrics">,
  count: number,
) {
  expect(client.queries).toHaveLength(1);
  expect(session.metrics()).toMatchObject({
    roundTripsUsed: 1,
    maxRoundTrips: 1,
    logicalStatements: count,
    statementsExecuted: count,
    history: [{ kind: "mutation-plan", statementCount: count }],
  });
}

async function checkDatabase(units: number | null, events: string[] = []) {
  const actual = await requirePool().query(`
    SELECT (SELECT units FROM stock) AS units, ARRAY(SELECT id FROM events) AS events
  `);
  expect(actual.rows).toEqual([{ units, events }]);
}

describe("A mixed statement observes the pre-write table snapshot", () => {
  it.each([true, false])(
    "returns the old and new values with write first = %s",
    async (writeFirst) => {
      const { client, session, db } = request();
      const select = () => db.query(read, [id]);
      const change = () => db.query(update, [4, id]);
      const calls = writeFirst ? [change(), select()] : [select(), change()];
      const results = await Promise.all(calls);
      expect(results[writeFirst ? 1 : 0]).toMatchObject({
        command: "SELECT",
        rowCount: 1,
        rows: [{ units: 7, price }],
      });
      expect(results[writeFirst ? 0 : 1]).toMatchObject({
        command: "UPDATE",
        rowCount: 1,
        rows: [{ units: 4, price }],
      });
      await checkDatabase(4);
      oneTrip(client, session, 2);
    },
  );

  it("keeps inserted rows invisible and deleted rows visible across multiple reads", async () => {
    const { client, session, db } = request();
    const [created, beforeInsert, beforeDelete, deleted, secondRead] = await Promise.all([
      db.query(insert, [event]),
      db.query("SELECT id FROM events WHERE id=$1", [event]),
      db.query({
        text: "SELECT price AS n, units AS n FROM stock WHERE id=$1",
        values: [id],
        rowMode: "array",
        types: { getTypeParser: (oid) => (value) => [oid, value] },
      }),
      db.query("DELETE FROM stock WHERE id=$1 RETURNING *", [id]),
      db.query(read, [id]),
    ]);
    expect(created).toMatchObject({ command: "INSERT", rowCount: 1, rows: [] });
    expect(beforeInsert).toMatchObject({ command: "SELECT", rowCount: 0, rows: [] });
    expect(beforeDelete.rows).toStrictEqual([
      [
        [1700, price],
        [23, "7"],
      ],
    ]);
    expect(deleted).toMatchObject({
      command: "DELETE",
      rowCount: 1,
      rows: [{ id, units: 7, price }],
    });
    expect(secondRead.rows).toStrictEqual([{ units: 7, price }]);
    await checkDatabase(null, [event]);
    oneTrip(client, session, 5);
  });

  it("keeps Drizzle's typed projections separate across a read and update", async () => {
    const client = new RecordingPgClient(requirePool());
    const session = createDrizzlePgSession({ client, sessionOptions });
    const { db } = session;
    const [old, changed] = await Promise.all([
      db
        .select({ prior: stock.units, amount: stock.price })
        .from(stock)
        .where(eq(stock.id, id))
        .limit(1),
      db
        .update(stock)
        .set({ units: 5 })
        .where(eq(stock.id, id))
        .returning({ remaining: stock.units }),
    ]);
    expect(old).toEqual([{ prior: 7, amount: price }]);
    expect(changed).toEqual([{ remaining: 5 }]);
    await checkDatabase(5);
    oneTrip(client, session, 2);
  });

  it("keeps a Kysely read on the old snapshot even when the update starts first", async () => {
    const { client, session } = request();
    const db = kysely(session);
    try {
      const [changed, prior] = await Promise.all([
        db
          .updateTable("stock")
          .set({ units: 3 })
          .where("id", "=", id)
          .returning("units")
          .executeTakeFirstOrThrow(),
        db
          .selectFrom("stock")
          .select(["units as before", "price"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow(),
      ]);
      expect(changed).toEqual({ units: 3 });
      expect(prior).toEqual({ before: 7, price });
      await checkDatabase(3);
      oneTrip(client, session, 2);
    } finally {
      await db.destroy();
    }
  });

  it("shares one snapshot across raw pg, Drizzle and Kysely on the same session", async () => {
    const { client, session, db } = request();
    const orm = withDrizzle(session);
    const sql = kysely(session);
    try {
      const [change, prior, other] = await Promise.all([
        db.query(update, [2, id]),
        orm.db.select().from(stock).where(eq(stock.id, id)),
        sql.selectFrom("stock").select("units").where("id", "=", id).execute(),
      ]);
      expect(change.rows).toEqual([{ units: 2, price }]);
      expect(prior).toEqual([{ id, units: 7, price }]);
      expect(other).toEqual([{ units: 7 }]);
      await checkDatabase(2);
      oneTrip(client, session, 3);
    } finally {
      await sql.destroy();
    }
  });
});

describe("Mixed batch rejection and error isolation", () => {
  async function refused(
    { client, session }: ReturnType<typeof request>,
    calls: readonly Promise<unknown>[],
    message: RegExp,
  ) {
    await Promise.all(calls.map((call) => expect(call).rejects.toThrow(message)));
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
    await checkDatabase(7);
  }

  it("requires a second opt-in even on a write-batching session", async () => {
    const req = request({ batchIndependentWrites: true });
    await refused(
      req,
      [req.db.query(read, [id]), req.db.query(update, [5, id])],
      /cannot share a batch with reads/iu,
    );
  });

  it.each([
    "SELECT units FROM stock FOR UPDATE",
    "SELECT units FROM stock FOR SHARE SKIP LOCKED",
    "SELECT units FROM stock WHERE id IN (SELECT id FROM events)",
    "SELECT abs(units) FROM stock",
    "SELECT count(*) FROM stock",
    "WITH prior AS (SELECT units FROM stock) SELECT * FROM prior",
    "SELECT units FROM stock JOIN events ON stock.id=events.id",
  ])("rejects every caller before dispatch for %s", async (text) => {
    const req = request();
    await refused(
      req,
      [req.db.query(insert, [event]), req.db.query(text), req.db.query(read, [id])],
      /snapshot/iu,
    );
  });

  it.each([
    ["INSERT INTO events (id) VALUES ($1) ON CONFLICT DO NOTHING", [event]],
    ["UPDATE stock SET units=abs($1) WHERE id=$2", [-3, id]],
    ["DELETE FROM stock WHERE id=(SELECT id FROM stock)", []],
  ] as const)(
    "checks the independent-write grammar even for a single %s",
    async (text, values) => {
      const req = request();
      await refused(
        req,
        [req.db.query(read, [id]), req.db.query(text, values)],
        /independent/iu,
      );
    },
  );

  it.each([
    ["an invalid read parameter", "not-a-uuid", 4, "22P02"],
    ["a failed write constraint", id, -1, "23514"],
  ] as const)(
    "rolls back the entire statement on %s",
    async (_reason, key, units, code) => {
      const { client, session, db } = request();
      const calls = [
        db.query(insert, [event]),
        db.query(read, [key]),
        db.query(update, [units, id]),
      ];
      await Promise.all(
        calls.map((call) => expect(call).rejects.toMatchObject({ code })),
      );
      await checkDatabase(7);
      oneTrip(client, session, 3);
    },
  );

  it("isolates a read parser failure after the database commits the update", async () => {
    const { client, session, db } = request();
    const before = db.query({
      text: read,
      values: [id],
      types: {
        getTypeParser: () => () => {
          throw new Error("Cannot decode snapshot");
        },
      },
    });
    const changed = db.query(update, [2, id]);
    await Promise.all([
      expect(before).rejects.toThrow("Cannot decode snapshot"),
      expect(changed).resolves.toMatchObject({ rows: [{ units: 2, price }] }),
    ]);
    await checkDatabase(2);
    oneTrip(client, session, 2);
  });
});
