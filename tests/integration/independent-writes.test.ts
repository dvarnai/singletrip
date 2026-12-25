import { eq } from "drizzle-orm";
import { integer, numeric, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { Kysely, PostgresDialect } from "kysely";
import { generateUuidV7 } from "singletrip";
import { createDrizzlePgSession, withDrizzle } from "singletrip/drizzle";
import { createPgSession, pgSql } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const events = pgTable("events", {
  id: uuid("id").primaryKey(),
  label: text("label").notNull(),
  amount: numeric("amount", { precision: 18, scale: 2 }).notNull().default("0"),
});
const stock = pgTable("stock", {
  id: uuid("id").primaryKey(),
  units: integer("units").notNull(),
});
const pending = pgTable("pending", { id: uuid("id").primaryKey() });

const { requirePool } = usePostgres(`
  CREATE TABLE events (id uuid PRIMARY KEY, label text NOT NULL,
    amount numeric(18,2) NOT NULL DEFAULT 0);
  CREATE TABLE stock (id uuid PRIMARY KEY, units integer NOT NULL);
  CREATE TABLE pending (id uuid PRIMARY KEY);
`);
const a = generateUuidV7();
const b = generateUuidV7();
const missing = generateUuidV7();
const insert = "INSERT INTO events (id, label) VALUES ($1, $2)";
const sessionOptions = { batchIndependentWrites: true };

beforeEach(async () => {
  const pool = requirePool();
  await pool.query("TRUNCATE events, stock, pending");
  await pool.query("INSERT INTO stock VALUES ($1, 5), ($2, 8)", [a, b]);
  await pool.query("INSERT INTO pending VALUES ($1), ($2)", [a, b]);
});

function request() {
  const client = new RecordingPgClient(requirePool());
  const session = createPgSession({ client, sessionOptions });
  return { client, session, db: session.db };
}

function kysely(session: PgSingleTripSession) {
  return new Kysely<{
    events: { id: string; label: string };
    stock: typeof stock.$inferSelect;
    pending: typeof pending.$inferSelect;
  }>({ dialect: new PostgresDialect({ pool: session.db.asPgPool() }) });
}

function verifyBatch(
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
    deduplicatedStatements: 0,
    history: [{ kind: "mutation-plan", statementCount: count }],
  });
}

async function state() {
  const result = await requirePool().query<{
    labels: string[];
    units: number[];
    pending: string[];
  }>(`
    SELECT ARRAY(SELECT label FROM events ORDER BY label) AS labels,
           ARRAY(SELECT units FROM stock ORDER BY units) AS units,
           ARRAY(SELECT id FROM pending ORDER BY id) AS pending
  `);
  return result.rows[0];
}

const unchanged = { labels: [], units: [5, 8], pending: [a, b] };

describe("Opt-in direct writes through raw pg", () => {
  it("keeps ordinary writes separate by default even if two trips are available", async () => {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client, sessionOptions: { maxRoundTrips: 2 } });
    await Promise.all([
      session.db.query(insert, [b, "later"]),
      session.db.query(insert, [a, "earlier"]),
    ]);
    expect(client.queries).toHaveLength(2);
    expect(session.metrics().roundTripsUsed).toBe(2);
    expect(await state()).toEqual({ ...unchanged, labels: ["earlier", "later"] });
  });

  it("routes different commands and reordered parameters to their own callers", async () => {
    const { client, session, db } = request();
    const [removed, recorded, changed] = await Promise.all([
      db.query("DELETE FROM pending WHERE id=$1 RETURNING id", [b]),
      db.query("INSERT INTO events (label, id) VALUES ($2, $1) RETURNING *", [a, "a,b"]),
      db.query(
        "UPDATE stock SET units=units-$1 WHERE id=$2 AND units>=$1 RETURNING units AS remaining",
        [2, a],
      ),
    ]);
    expect(removed).toMatchObject({ command: "DELETE", rowCount: 1, rows: [{ id: b }] });
    expect(recorded).toMatchObject({
      command: "INSERT",
      rowCount: 1,
      rows: [{ id: a, label: "a,b", amount: "0.00" }],
    });
    expect(changed).toMatchObject({
      command: "UPDATE",
      rowCount: 1,
      rows: [{ remaining: 3 }],
    });
    expect(await state()).toEqual({ labels: ["a,b"], units: [3, 8], pending: [a] });
    verifyBatch(client, session, 3);
  });

  it("reports affected rows for each command without a RETURNING clause", async () => {
    const { client, session, db } = request();
    const results = await Promise.all([
      db.query(insert + ", ($3, $4)", [b, "second", a, "first"]),
      db.query("UPDATE stock SET units=$1 WHERE units>$2", [14, 4]),
      db.query("DELETE FROM pending WHERE id=$1", [missing]),
    ]);
    expect(results).toMatchObject([
      { command: "INSERT", rowCount: 2, rows: [] },
      { command: "UPDATE", rowCount: 2, rows: [] },
      { command: "DELETE", rowCount: 0, rows: [] },
    ]);
    expect(await state()).toEqual({
      ...unchanged,
      labels: ["first", "second"],
      units: [14, 14],
    });
    verifyBatch(client, session, 3);
  });

  it("keeps an empty RETURNING result between two populated result slots", async () => {
    const { client, session, db } = request();
    const results = await Promise.all([
      db.query(insert + " RETURNING label", [a, "start"]),
      db.query("UPDATE stock SET units=$1 WHERE id=$2 RETURNING *", [3, missing]),
      db.query("DELETE FROM pending WHERE id=$1 RETURNING id", [b]),
    ]);
    expect(results).toMatchObject([
      { command: "INSERT", rowCount: 1, rows: [{ label: "start" }] },
      { command: "UPDATE", rowCount: 0, rows: [] },
      { command: "DELETE", rowCount: 1, rows: [{ id: b }] },
    ]);
    expect(await state()).toEqual({ labels: ["start"], units: [5, 8], pending: [a] });
    verifyBatch(client, session, 3);
  });

  it("preserves positional aliases and per-call parsers for two inserts into the same table", async () => {
    const { client, session, db } = request();
    const text = "INSERT INTO events (id, label, amount) VALUES ($1, $2, $3)";
    const amount = "9007199254740993.25";
    const [custom, standard] = await Promise.all([
      db.query({
        text: text + " RETURNING amount AS v, label AS v, id AS v",
        values: [b, "second", amount],
        rowMode: "array",
        types: { getTypeParser: (oid) => (value) => [oid, value] },
      }),
      db.query(text + " RETURNING label, amount, id", [a, "first", amount]),
    ]);
    expect(custom.rows).toStrictEqual([
      [
        [1700, amount],
        [25, "second"],
        [2950, b],
      ],
    ]);
    expect(standard.rows).toStrictEqual([{ label: "first", amount, id: a }]);
    expect(await state()).toEqual({ ...unchanged, labels: ["first", "second"] });
    verifyBatch(client, session, 2);
  });
});

describe("Ordinary ORM writes on a shared request", () => {
  it("batches Drizzle builders, including default columns and partial projections", async () => {
    const client = new RecordingPgClient(requirePool());
    const session = createDrizzlePgSession({ client, sessionOptions });
    const [created, updated, deleted] = await Promise.all([
      session.db.insert(events).values({ id: a, label: "created" }).returning(),
      session.db
        .update(stock)
        .set({ units: 12 })
        .where(eq(stock.id, b))
        .returning({ remaining: stock.units, item: stock.id }),
      session.db.delete(pending).where(eq(pending.id, a)),
    ]);
    expect(created).toEqual([{ id: a, label: "created", amount: "0.00" }]);
    expect(updated).toEqual([{ remaining: 12, item: b }]);
    expect(deleted).toMatchObject({ rowCount: 1, command: "DELETE", rows: [] });
    expect(await state()).toEqual({ labels: ["created"], units: [5, 12], pending: [b] });
    verifyBatch(client, session, 3);
  });

  it("preserves Kysely's affected-row counts across three client leases", async () => {
    const { session, client } = request();
    const db = kysely(session);
    try {
      const [created, updated, deleted] = await Promise.all([
        db
          .insertInto("events")
          .values({ id: a, label: "reserved" })
          .executeTakeFirstOrThrow(),
        db
          .updateTable("stock")
          .set({ units: 6 })
          .where("units", ">", 4)
          .executeTakeFirstOrThrow(),
        db
          .deleteFrom("pending")
          .where("id", "=", b)
          .returning("id")
          .executeTakeFirstOrThrow(),
      ]);
      expect(created.numInsertedOrUpdatedRows).toBe(1n);
      expect(updated.numUpdatedRows).toBe(2n);
      expect(deleted).toEqual({ id: b });
      expect(await state()).toEqual({
        labels: ["reserved"],
        units: [6, 6],
        pending: [a],
      });
      verifyBatch(client, session, 3);
    } finally {
      await db.destroy();
    }
  });

  it("combines raw pg, Drizzle and Kysely writes in one Promise.all", async () => {
    const { session, client, db } = request();
    const orm = withDrizzle(session);
    const sql = kysely(session);
    try {
      const [recorded, updated, removed] = await Promise.all([
        db.query(insert + " RETURNING label", [a, "mixed"]),
        orm.db.update(stock).set({ units: 3 }).where(eq(stock.id, a)).returning(),
        sql.deleteFrom("pending").where("id", "=", b).executeTakeFirstOrThrow(),
      ]);
      expect(recorded.rows).toEqual([{ label: "mixed" }]);
      expect(updated).toEqual([{ id: a, units: 3 }]);
      expect(removed.numDeletedRows).toBe(1n);
      expect(await state()).toEqual({ labels: ["mixed"], units: [3, 8], pending: [a] });
      verifyBatch(client, session, 3);
    } finally {
      await sql.destroy();
    }
  });
});

describe("Independent write failures", () => {
  it("keeps identical inserts distinct and rolls everything back on their key conflict", async () => {
    const { client, session, db } = request();
    const writes = [
      db.query(insert, [a, "same"]),
      db.query("UPDATE stock SET units=$1 WHERE id=$2 RETURNING units", [3, a]),
      db.query(insert, [a, "same"]),
    ];
    await Promise.all(
      writes.map((write) => expect(write).rejects.toMatchObject({ code: "23505" })),
    );
    expect(await state()).toEqual(unchanged);
    verifyBatch(client, session, 3);
  });

  it("isolates a throwing result parser after both writes have committed", async () => {
    const { client, session, db } = request();
    const broken = db.query({
      text: insert + " RETURNING label",
      values: [a, "one"],
      types: {
        getTypeParser: () => () => {
          throw new Error("Cannot decode label");
        },
      },
    });
    const healthy = db.query(insert + " RETURNING label", [b, "two"]);
    await Promise.all([
      expect(broken).rejects.toThrow("Cannot decode label"),
      expect(healthy).resolves.toMatchObject({ rowCount: 1, rows: [{ label: "two" }] }),
    ]);
    expect(await state()).toEqual({ ...unchanged, labels: ["one", "two"] });
    verifyBatch(client, session, 2);
  });

  it("preserves direct-write restrictions for an unverified context guard", async () => {
    const { client, session, db } = request();
    session.addContextGuard("admission", pgSql`SELECT 1 WHERE false`);
    const writes = [db.query(insert, [a, "one"]), db.query(insert, [b, "two"])];
    await Promise.all(
      writes.map((write) => expect(write).rejects.toThrow(/unverified context guards/iu)),
    );
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
    expect(await state()).toEqual(unchanged);
  });

  it.each([
    ["INSERT INTO events (id,label) VALUES ($1, 'other') ON CONFLICT DO NOTHING", [b]],
    ["UPDATE stock SET units=abs($1) WHERE id=$2", [-3, a]],
    ["UPDATE stock SET units=(SELECT max(units) FROM stock) WHERE id=$1", [a]],
    ["DELETE FROM pending WHERE id=$1 RETURNING lower(id::text)", [b]],
    [
      "WITH changed AS (DELETE FROM pending WHERE id=$1 RETURNING id) SELECT id FROM changed",
      [b],
    ],
    ['UPDATE public."events" SET label=$1 WHERE id=$2', ["conflict", a]],
    ["DELETE FROM events WHERE id=$1", [b]],
  ] as const)("rejects the whole group before dispatch for %s", async (text, values) => {
    const { client, session, db } = request();
    const writes = [db.query(insert, [a, "first"]), db.query(text, values)];
    await Promise.all(
      writes.map((write) => expect(write).rejects.toThrow(/independent/iu)),
    );
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
    expect(await state()).toEqual(unchanged);
  });
});
