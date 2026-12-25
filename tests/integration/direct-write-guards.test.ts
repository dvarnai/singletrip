import { eq } from "drizzle-orm";
import { integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import {
  generateUuidV7,
  GuardRejectedError,
  UnsupportedCapabilityError,
} from "singletrip";
import type { SessionOptions } from "singletrip";
import { createDrizzlePgSession, withDrizzle } from "singletrip/drizzle";
import { createPgSession, pgSql } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const members = pgTable("members", { id: uuid("id").primaryKey() });
const entries = pgTable("entries", {
  id: uuid("id").primaryKey(),
  label: text("label").notNull(),
  qty: integer("qty").notNull().default(11),
});
const actor = generateUuidV7();
const item = generateUuidV7();
const first = generateUuidV7();
const second = generateUuidV7();
const amount = "9007199254740993.25";
const insert = "INSERT INTO entries (id, label) VALUES ($1, $2)";
const change = "UPDATE stock SET units=units-$1 WHERE id=$2 AND units>=$1";
const auth = pgSql`SELECT id FROM members WHERE id=${actor}`;
const batching = { batchIndependentWrites: true };
const snapshots = { ...batching, allowPreWriteSnapshotReads: true };

const { requirePool, requireContainer } = usePostgres(`
  CREATE TABLE members (id uuid PRIMARY KEY, divisor int NOT NULL DEFAULT 0);
  CREATE TABLE stock (id uuid PRIMARY KEY, units integer NOT NULL CHECK (units>=0),
                      price numeric(18,2) NOT NULL);
  CREATE TABLE entries (id uuid PRIMARY KEY, label text NOT NULL,
                        qty integer NOT NULL DEFAULT 11);
  CREATE TABLE signals (n integer NOT NULL DEFAULT 9);
  CREATE TABLE readings (n integer NOT NULL, recorded boolean NOT NULL DEFAULT false);
  CREATE ROLE reading_writer NOLOGIN;
  GRANT INSERT (n) ON readings TO reading_writer;
  GRANT INSERT ON signals TO reading_writer;
  CREATE TABLE observed (entry_id uuid NOT NULL);
  CREATE FUNCTION observe_entry() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO observed VALUES (NEW.id);
      RETURN NEW;
    END;
  $$;
  CREATE TRIGGER after_entry AFTER INSERT ON entries
    FOR EACH ROW EXECUTE FUNCTION observe_entry();
  CREATE VIEW unreadable AS SELECT 1 / divisor AS n FROM members;
`);

beforeEach(async () => {
  const pool = requirePool();
  await pool.query("TRUNCATE members, stock, entries, signals, readings, observed");
  await pool.query("INSERT INTO members (id) VALUES ($1)", [actor]);
  await pool.query("INSERT INTO stock VALUES ($1, 7, $2)", [item, amount]);
});

function request(sessionOptions: SessionOptions = {}) {
  const client = new RecordingPgClient(requirePool());
  const session = createPgSession({ client, sessionOptions });
  return { client, session, db: session.db };
}

function kysely(session: PgSingleTripSession) {
  return new Kysely<{
    stock: { id: string; units: number; price: string };
    members: { id: string };
  }>({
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
    logicalStatements: count,
    statementsExecuted: count,
    history: [{ kind: "mutation-plan", statementCount: count }],
  });
}

async function state() {
  const result = await requirePool().query<{
    units: number | null;
    entries: string[];
    observed: string[];
    signals: number[];
  }>(`
    SELECT (SELECT units FROM stock) AS units,
      ARRAY(SELECT label || '-' || qty::text FROM entries ORDER BY label) AS entries,
      ARRAY(SELECT entry_id FROM observed ORDER BY entry_id) AS observed,
      ARRAY(SELECT n FROM signals) AS signals
  `);
  return result.rows[0];
}

const unchanged = { units: 7, entries: [], observed: [], signals: [] };
const bothInserted = {
  ...unchanged,
  entries: ["a-11", "b-11"],
  observed: [first, second],
};

async function denied(call: Promise<unknown>, failed: string) {
  const error: unknown = await call.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(GuardRejectedError);
  expect(error).toMatchObject({ failedGuards: [failed] });
}

describe("Automatic context guards on a single direct write", () => {
  it("binds a guard and a conditional update without losing positional type parsers", async () => {
    const { session, client, db } = request();
    session.addContextGuard("auth:session", auth);
    session.addContextGuard(
      "permission:stock",
      pgSql`SELECT id FROM stock WHERE id=${item}`,
    );
    const result = await db.query({
      text: change + " RETURNING units AS value, price AS value, id AS value",
      values: [2, item],
      rowMode: "array",
      types: { getTypeParser: (oid) => (value) => [oid, value] },
    });
    expect(result).toMatchObject({ command: "UPDATE", rowCount: 1 });
    expect(result.rows).toStrictEqual([
      [
        [23, "5"],
        [1700, amount],
        [2950, item],
      ],
    ]);
    expect(await state()).toEqual({ ...unchanged, units: 5 });
    oneTrip(client, session, 3);
  });

  it.each([2, 20])(
    "reports the actual affected count for a debit of %i without RETURNING",
    async (debit) => {
      const { session, client, db } = request();
      session.addContextGuard("auth:session", auth);
      const result = await db.query(change, [debit, item]);
      expect(result).toMatchObject({
        command: "UPDATE",
        rowCount: debit === 2 ? 1 : 0,
        rows: [],
      });
      expect(await state()).toEqual({ ...unchanged, units: debit === 2 ? 5 : 7 });
      oneTrip(client, session, 2);
    },
  );

  it.each([true, false])(
    "gates every UUID tuple, default and row trigger when permitted=%s",
    async (allowed) => {
      const { session, client, db } = request();
      session.addContextGuard(
        "auth:session",
        pgSql`SELECT id FROM members WHERE id=${allowed ? actor : first}`,
      );
      const result = db.query(
        "INSERT INTO entries (id, label, qty) VALUES ($1, $2, DEFAULT), ($3, $4, DEFAULT)",
        [first, "a", second, "b"],
      );
      if (allowed) {
        await expect(result).resolves.toMatchObject({
          command: "INSERT",
          rowCount: 2,
          rows: [],
        });
      } else {
        await denied(result, "auth:session");
      }
      expect(await state()).toEqual(allowed ? bothInserted : unchanged);
      oneTrip(client, session, 2);
    },
  );

  it.each([1, 3])(
    "checks permission for an all-default insert of size %i",
    async (count) => {
      const { session, client, db } = request();
      session.addContextGuard("auth:session", auth);
      const values = Array.from({ length: count }, () => "(DEFAULT)").join(", ");
      const result = await db.query(
        "INSERT INTO signals (n) VALUES " + values + " RETURNING n",
      );
      expect(result.rowCount).toBe(count);
      expect(result.rows).toEqual(Array.from({ length: count }, () => ({ n: 9 })));
      expect(await state()).toEqual({
        ...unchanged,
        signals: Array.from({ length: count }, () => 9),
      });
      oneTrip(client, session, 2);
    },
  );
});

describe("ORM writes with pending context guards", () => {
  it.each([true, false])(
    "checks a Drizzle builder before inserting with defaults, permitted=%s",
    async (allowed) => {
      const client = new RecordingPgClient(requirePool());
      const session = createDrizzlePgSession({ client });
      const { db } = session;
      session.addContextGuard(
        "auth:session",
        db
          .select()
          .from(members)
          .where(eq(members.id, allowed ? actor : first)),
      );
      const write = db
        .insert(entries)
        .values({ id: first, label: "a" })
        .returning()
        .execute();
      if (allowed) {
        expect(await write).toEqual([{ id: first, label: "a", qty: 11 }]);
        expect(await state()).toEqual({
          ...unchanged,
          entries: ["a-11"],
          observed: [first],
        });
      } else {
        await denied(write, "auth:session");
        expect(await state()).toEqual(unchanged);
      }
      oneTrip(client, session, 2);
    },
  );

  it.each([true, false])(
    "applies a Kysely guard to a leased DELETE, permitted=%s",
    async (allowed) => {
      const { session, client } = request();
      const db = kysely(session);
      try {
        session.addContextGuard(
          "permission:delete",
          db
            .selectFrom("members")
            .select("id")
            .where("id", "=", allowed ? actor : first),
        );
        const write = db
          .deleteFrom("stock")
          .where("id", "=", item)
          .returning(["units", "price"])
          .execute();
        if (allowed) {
          expect(await write).toEqual([{ units: 7, price: amount }]);
          expect(await state()).toEqual({ ...unchanged, units: null });
        } else {
          await denied(write, "permission:delete");
          expect(await state()).toEqual(unchanged);
        }
        oneTrip(client, session, 2);
      } finally {
        await db.destroy();
      }
    },
  );
});

describe("One authorization decision across three clients", () => {
  it.each([true, false])(
    "gates raw pg, Drizzle and Kysely together, permitted=%s",
    async (allowed) => {
      const { client, session, db } = request(batching);
      const orm = withDrizzle(session);
      const sql = kysely(session);
      try {
        session.addContextGuard(
          "auth:session",
          pgSql`SELECT id FROM members WHERE id=${allowed ? actor : first}`,
        );
        const signals = db.query("INSERT INTO signals (n) VALUES (DEFAULT), (DEFAULT)");
        const entry = orm.db
          .insert(entries)
          .values({ id: first, label: "a" })
          .returning()
          .execute();
        const changed = sql
          .updateTable("stock")
          .set({ units: 3 })
          .where("id", "=", item)
          .executeTakeFirstOrThrow();
        if (allowed) {
          const [created, added, updated] = await Promise.all([signals, entry, changed]);
          expect(created).toMatchObject({ command: "INSERT", rowCount: 2, rows: [] });
          expect(added).toEqual([{ id: first, label: "a", qty: 11 }]);
          expect(updated.numUpdatedRows).toBe(1n);
          expect(await state()).toEqual({
            units: 3,
            entries: ["a-11"],
            observed: [first],
            signals: [9, 9],
          });
        } else {
          await Promise.all(
            [signals, entry, changed].map((call) => denied(call, "auth:session")),
          );
          expect(await state()).toEqual(unchanged);
        }
        oneTrip(client, session, 4);
      } finally {
        await sql.destroy();
      }
    },
  );
});

describe("Pending checks on independent write batches", () => {
  it.each([true, false])(
    "checks guards registered after submission but before dispatch, permitted=%s",
    async (allowed) => {
      const { session, client, db } = request(batching);
      const added = db.query(insert + " RETURNING id, qty", [first, "a"]);
      const changed = db.query(change, [2, item]);
      session.addContextGuard("auth:session", auth);
      session.addContextGuard(
        "permission:write",
        pgSql`SELECT 1 WHERE ${allowed}::boolean`,
      );
      expect(client.queries).toHaveLength(0);
      if (allowed) {
        const [created, updated] = await Promise.all([added, changed]);
        expect(created).toMatchObject({
          command: "INSERT",
          rowCount: 1,
          rows: [{ id: first, qty: 11 }],
        });
        expect(updated).toMatchObject({ command: "UPDATE", rowCount: 1, rows: [] });
        expect(await state()).toEqual({
          ...unchanged,
          entries: ["a-11"],
          observed: [first],
          units: 5,
        });
      } else {
        await Promise.all([
          denied(added, "permission:write"),
          denied(changed, "permission:write"),
        ]);
        expect(await state()).toEqual(unchanged);
      }
      oneTrip(client, session, 4);
    },
  );

  it.each(["auth:session", "permission:write"])(
    "stops at %s without evaluating a later guard or snapshot",
    async (failure) => {
      const { session, client, db } = request(snapshots);
      session.addContextGuard(
        "auth:session",
        failure === "auth:session" ? pgSql`SELECT 1 WHERE FALSE` : auth,
      );
      session.addContextGuard("permission:write", pgSql`SELECT 1 WHERE FALSE`);
      // Both the guard and snapshot would divide by zero if evaluated.
      session.addContextGuard("unreached", pgSql`SELECT n FROM unreadable WHERE n>0`);
      const calls = [
        db.query("SELECT n FROM unreadable"),
        db.query("UPDATE stock SET units=$1 WHERE id=$2", [-1, item]),
        db.query(insert, [first, "a"]),
      ];
      await Promise.all(calls.map((call) => denied(call, failure)));
      expect(await state()).toEqual(unchanged);
      oneTrip(client, session, 6);
    },
  );

  it("returns an authorized snapshot without making an empty read veto the update", async () => {
    const { session, client, db } = request(snapshots);
    session.addContextGuard("auth:session", auth);
    const [prior, changed, empty] = await Promise.all([
      db.query("SELECT units, price FROM stock WHERE id=$1", [item]),
      db.query(change + " RETURNING units, price", [2, item]),
      db.query("SELECT id FROM entries WHERE id=$1", [first]),
    ]);
    expect(prior.rows).toStrictEqual([{ units: 7, price: amount }]);
    expect(changed.rows).toStrictEqual([{ units: 5, price: amount }]);
    expect(empty).toMatchObject({ command: "SELECT", rows: [], rowCount: 0 });
    expect(await state()).toEqual({ ...unchanged, units: 5 });
    oneTrip(client, session, 4);
  });

  it.each([false, true])(
    "rechecks a revoked membership inside a scoped follow-up, batching=%s",
    async (batched) => {
      const { session, client, db } = request({ batchIndependentWrites: batched });
      session.addContextGuard("auth:session", auth);
      await db.query(change, [1, item]);
      await requirePool().query("DELETE FROM members WHERE id=$1", [actor]);
      await session.withAdditionalBudget(1, "check membership again", async () => {
        await denied(db.query(change, [1, item]), "auth:session");
      });
      expect(await state()).toEqual({ ...unchanged, units: 6 });
      expect(client.queries).toHaveLength(2);
      expect(session.metrics().history).toMatchObject([
        { kind: "mutation-plan", statementCount: 2 },
        {
          kind: "mutation-plan",
          statementCount: 2,
          allowanceReason: "check membership again",
        },
      ]);
    },
  );
});

describe("Guarded inserts preserve PostgreSQL column validation", () => {
  it("keeps the explicit DEFAULT column's INSERT requirement across the entire batch", async () => {
    const limited = new pg.Pool({
      connectionString: requireContainer().getConnectionUri(),
      // pg can discard the connection after the expected native error.
      // Every checkout must use the same restricted role.
      options: "-c role=reading_writer",
      max: 1,
    });
    try {
      const text = "INSERT INTO readings (n, recorded) VALUES ($1, DEFAULT)";
      await expect(limited.query(text, [10])).rejects.toMatchObject({ code: "42501" });
      expect((await limited.query("SELECT current_user")).rows).toEqual([
        { current_user: "reading_writer" },
      ]);

      const client = new RecordingPgClient(limited);
      const session = createPgSession({ client, sessionOptions: batching });
      session.addContextGuard("admission", pgSql`SELECT 1`);
      const writes = [
        session.db.query("INSERT INTO signals (n) VALUES ($1)", [2]),
        session.db.query(text, [10]),
      ];
      await Promise.all(
        writes.map((write) =>
          expect(write).rejects.toBeInstanceOf(UnsupportedCapabilityError),
        ),
      );
      oneTrip(client, session, 3);
      expect((await requirePool().query("SELECT * FROM readings")).rows).toEqual([]);
      expect(await state()).toEqual(unchanged);
    } finally {
      await limited.end();
    }
  });

  it.each([
    ["INSERT INTO signals (n, missing) VALUES (42, DEFAULT)", true],
    ["INSERT INTO signals (missing) VALUES (DEFAULT), (DEFAULT)", false],
  ] as const)("retains a defaulted column name in %s", async (text, allowed) => {
    const { session, client, db } = request();
    session.addContextGuard("auth:session", pgSql`SELECT 1 WHERE ${allowed}::boolean`);
    await expect(requirePool().query(text)).rejects.toMatchObject({ code: "42703" });
    await expect(db.query(text)).rejects.toMatchObject({ code: "42703" });
    expect(await state()).toEqual(unchanged);
    oneTrip(client, session, 2);
  });

  it("does not round a rejected integer parameter through a shared numeric type", async () => {
    const { session, client, db } = request();
    session.addContextGuard("auth:session", auth);
    const text = "INSERT INTO signals (n) VALUES ($1), (12.50)";
    // PostgreSQL binds the first row as integer. A standalone VALUES expression
    // would instead promote it to numeric and silently store 3 on assignment.
    await expect(requirePool().query(text, ["3.10"])).rejects.toMatchObject({
      code: "22P02",
    });
    await expect(db.query(text, ["3.10"])).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    expect(await state()).toEqual(unchanged);
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
  });
});

describe("Statements outside automatic guard support", () => {
  it.each([
    ["TRUNCATE signals", []],
    ["EXPLAIN ANALYZE DELETE FROM signals", []],
    ["SELECT 1 INTO copied_signals", []],
    ["UPDATE stock SET units=0", []],
    ["DELETE FROM stock", []],
    ["UPDATE stock SET units=(SELECT max(units) FROM stock) WHERE id=$1", [item]],
    ["DELETE FROM stock WHERE id IN (SELECT id FROM stock)", []],
    [insert + " ON CONFLICT DO NOTHING", [first, "a"]],
    ["INSERT INTO entries (id, label) SELECT id, 'a' FROM members", []],
    [
      "INSERT INTO entries (id,label,qty) VALUES ($1,'a',DEFAULT),($2,'b',3)",
      [first, second],
    ],
    [
      "MERGE INTO stock USING (SELECT $1::uuid AS id) s ON stock.id=s.id WHEN MATCHED THEN UPDATE SET units=0",
      [item],
    ],
  ] as const)("rejects %s without spending a trip", async (text, values) => {
    const { session, client, db } = request();
    session.addContextGuard("auth:session", auth);
    await expect(db.query(text, values)).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    expect(await state()).toEqual(unchanged);
    expect(session.metrics().roundTripsUsed).toBe(0);
    expect(client.queries).toHaveLength(0);
  });

  it("rejects every queued write if a sibling cannot accept a guard", async () => {
    const { session, client, db } = request(batching);
    session.addContextGuard("auth:session", auth);
    const writes = [db.query(insert, [first, "a"]), db.query("DELETE FROM stock")];
    await Promise.all(
      writes.map((write) =>
        expect(write).rejects.toBeInstanceOf(UnsupportedCapabilityError),
      ),
    );
    expect(await state()).toEqual(unchanged);
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
  });
});
