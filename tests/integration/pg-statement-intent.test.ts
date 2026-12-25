import { describe, expect, it } from "vitest";
import type { PgSingleTripSession } from "singletrip/pg";
import { createPgSession, pgSql } from "../../src/connectors/pg/index.ts";
import {
  RoundTripBudgetExceededError,
  UnsupportedCapabilityError,
} from "../../src/index.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const returningCte = `WITH changed AS (
  UPDATE work_items SET attempts = attempts + 1 WHERE id = $1 RETURNING id, attempts
) SELECT id, attempts, attempts::numeric AS amount FROM changed`;

async function fusedLock(session: PgSingleTripSession) {
  "use singletrip";
  const result = await session.db.query(`WITH locked AS (
    SELECT id FROM work_items WHERE id = 1 FOR NO KEY UPDATE NOWAIT
  ) SELECT id FROM locked`);
  return result.rows;
}

async function fusedChange(session: PgSingleTripSession) {
  "use singletrip";
  const result = await session.db.query(`WITH changed AS (
    UPDATE work_items SET attempts = attempts + 1 WHERE id = 5 RETURNING id
  ) SELECT id FROM changed`);
  return result.rows;
}

async function fusedOuterUpdate(session: PgSingleTripSession) {
  "use singletrip";
  const result = await session.db.query(`WITH target AS (SELECT 6 AS id)
    UPDATE work_items SET attempts = attempts + 1 WHERE id IN (SELECT id FROM target) RETURNING id`);
  return result.rows;
}

describe("PostgreSQL locking reads and top-level WITH writes", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE work_items (id integer PRIMARY KEY, attempts integer NOT NULL);
    INSERT INTO work_items SELECT n, 0 FROM generate_series(1, 12) AS items(n);
  `);

  function setup() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    return { client, session, db: session.db };
  }

  async function attempts(id: number) {
    return (
      await requirePool().query<{ attempts: number }>(
        "SELECT attempts FROM work_items WHERE id = $1",
        [id],
      )
    ).rows;
  }

  it.each(["SKIP LOCKED", "NOWAIT", "OF w SKIP LOCKED"])(
    "keeps rows and batches a FOR UPDATE %s read",
    async (locking) => {
      const { client, session, db } = setup();
      const text = `WITH locked AS (
        SELECT w.id FROM work_items w WHERE w.id = $1 FOR UPDATE ${locking}
      ) SELECT id FROM locked`;
      const [locked, other] = await Promise.all([
        db.query(text, [1]),
        db.query("SELECT 17 AS value"),
      ]);
      expect(locked.rows).toEqual([{ id: 1 }]);
      expect(other.rows).toEqual([{ value: 17 }]);
      expect(client.queries).toHaveLength(1);
      expect(session.metrics().history[0]?.kind).toBe("read-fused");
    },
  );

  it("preserves locking rows in a transformed method", async () => {
    const { client, session } = setup();
    expect(await fusedLock(session)).toEqual([{ id: 1 }]);
    expect(client.queries).toHaveLength(1);
    expect(client.executedSql[0]).toContain("singletrip:fuse");
  });

  it("executes a changing CTE once at the top level and returns the outer SELECT", async () => {
    const { client, session, db } = setup();
    const result = await db.query(returningCte, [2]);
    expect(result).toMatchObject({
      command: "SELECT",
      rowCount: 1,
      rows: [{ id: 2, attempts: 1, amount: "1" }],
    });
    expect(client.queries).toEqual([{ text: returningCte, values: [2] }]);
    expect(session.metrics().history[0]?.kind).toBe("mutation-plan");
    await expect(db.query(returningCte, [2])).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    expect(client.queries).toHaveLength(1);
    expect(await attempts(2)).toEqual([{ attempts: 1 }]);
  });

  it("keeps duplicate positional columns and custom parsers for top-level writes", async () => {
    const { client, db } = setup();
    const result = await db.query({
      text: `WITH changed AS (
        UPDATE work_items SET attempts = attempts + 1 WHERE id = $1 RETURNING id, attempts
      ) SELECT id AS n, attempts AS n FROM changed`,
      values: [3],
      rowMode: "array",
      types: { getTypeParser: (oid) => (value) => [oid, value] },
    });
    expect(result.rows).toEqual([
      [
        [23, "3"],
        [23, "1"],
      ],
    ]);
    expect(client.queries).toHaveLength(1);
  });

  it("blocks standalone CTE writes behind pending guards without consuming a trip", async () => {
    const { client, session, db } = setup();
    session.addContextGuard("deny", pgSql`SELECT 1 WHERE false`);
    await expect(db.query(returningCte, [4])).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
    expect(await attempts(4)).toEqual([{ attempts: 0 }]);
  });

  it("does not execute a CTE write in a guarded read callback", async () => {
    const { client, session, db } = setup();
    const guarded = session.readWithGuards(
      { deny: pgSql`SELECT 1 WHERE false` },
      async () => {
        await Promise.resolve();
        return db.query(returningCte, [4]);
      },
    );
    await expect(guarded).rejects.toThrow("guarded read callback");
    expect(await attempts(4)).toEqual([{ attempts: 0 }]);
    expect(client.executedSql).toEqual(["SELECT 1 WHERE false"]);
  });

  it.each([
    { execute: fusedChange, id: 5 },
    { execute: fusedOuterUpdate, id: 6 },
  ])(
    "rejects unsafe WITH writes in fusion before dispatch for item $id",
    async ({ execute, id }) => {
      const { client, session } = setup();
      session.addContextGuard("deny", pgSql`SELECT 1 WHERE false`);
      await expect(execute(session)).rejects.toBeInstanceOf(UnsupportedCapabilityError);
      expect(client.queries).toHaveLength(0);
      expect(session.metrics().roundTripsUsed).toBe(0);
      expect(await attempts(id)).toEqual([{ attempts: 0 }]);
    },
  );

  it("reports the outer DML command and preserves RETURNING", async () => {
    const { client, db } = setup();
    const result = await db.query(`WITH target AS (SELECT 7 AS id)
      UPDATE work_items SET attempts = attempts + 1 WHERE id IN (SELECT id FROM target)
      RETURNING id, attempts`);
    expect(result).toMatchObject({ command: "UPDATE", rows: [{ id: 7, attempts: 1 }] });
    expect(client.queries).toHaveLength(1);
  });

  it("keeps an outer SELECT even when the changing CTE itself returns no rows", async () => {
    const { client, db } = setup();
    const result = await db.query(`WITH changed AS (
      UPDATE work_items SET attempts = attempts + 1 WHERE id = 8
    ) SELECT 'done' AS status`);
    expect(result.rows).toEqual([{ status: "done" }]);
    expect(client.queries).toHaveLength(1);
    expect(await attempts(8)).toEqual([{ attempts: 1 }]);
  });

  it("uses an explicitly authorized follow-up after successful eager verification", async () => {
    const { client, session, db } = setup();
    session.addContextGuard("allow", pgSql`SELECT 1`);
    const checked = await session.verifyContextGuards({
      followUpBudget: { additionalTrips: 1, reason: "approved CTE" },
    });
    expect(checked.ok).toBe(true);
    const result = await db.query(returningCte, [9]);
    expect(result.rows).toEqual([{ id: 9, attempts: 1, amount: "1" }]);
    expect(client.queries).toHaveLength(2);
    expect(session.metrics().history[1]?.allowanceReason).toBe("approved CTE");
    expect(await attempts(9)).toEqual([{ attempts: 1 }]);
  });

  it("runs a standalone MERGE outside the CTE envelope", async () => {
    const { client, db } = setup();
    const text = `MERGE INTO work_items w USING (SELECT 10 AS id) s ON w.id = s.id
      WHEN MATCHED THEN UPDATE SET attempts = attempts + 1`;
    const result = await db.query(text);
    expect(result).toMatchObject({ command: "MERGE", rowCount: 1, rows: [] });
    expect(client.executedSql).toEqual([text]);
    expect(await attempts(10)).toEqual([{ attempts: 1 }]);
  });

  it.each([true, false])(
    "preserves explicit guarded raw writes with read-only CTEs (allow %s)",
    async (allow) => {
      const { client, session } = setup();
      const id = allow ? 11 : 12;
      const update = pgSql`WITH target AS (SELECT ${id}::int AS id)
      UPDATE work_items SET attempts = attempts + 1 WHERE id IN (SELECT id FROM target)`;
      const outcome = await session.mutate({
        guards: { allow: pgSql`SELECT 1 WHERE ${allow}` },
        steps: {
          edit: session.step.raw({
            unguarded: pgSql`${update} RETURNING id`,
            guarded: (predicate) =>
              pgSql`${update} AND ${pgSql.raw(predicate)} RETURNING id`,
          }),
        },
      });
      expect(outcome.ok).toBe(allow);
      expect(client.queries).toHaveLength(1);
      expect(await attempts(id)).toEqual([{ attempts: allow ? 1 : 0 }]);
    },
  );
});
