import { describe, expect, it } from "vitest";
import type { PgSingleTripSession } from "singletrip/pg";
import {
  adaptNodePgPool,
  createPgSession,
  pgSql,
} from "../../src/connectors/pg/index.ts";
import { GuardRejectedError } from "../../src/index.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const parser = { getTypeParser: (oid: number) => (v: string) => String(oid) + ":" + v };
const updateSql = "UPDATE snapshots SET visits = visits + 1 WHERE id = 1 RETURNING *";

async function readSnapshots(session: PgSingleTripSession) {
  "use singletrip";
  const all = await session.db.query("SELECT * FROM snapshots ORDER BY id");
  const tuples = await session.db.query({
    text: "SELECT id, amount AS value, note AS value FROM snapshots ORDER BY id",
    rowMode: "array",
    types: parser,
  });
  const missing = await session.db.query("SELECT id FROM snapshots WHERE id < 0");
  return [all.rows, tuples.rows, missing.rows];
}

async function gatedSnapshots(session: PgSingleTripSession, key: number) {
  "use singletrip";
  const visible = (
    await session.db.query("SELECT id FROM snapshots WHERE id = $1", [key])
  ).rows;
  if (visible.length === 0) {
    return null;
  }
  // With key = -1 the first denominator is zero. A rejected gate must leave
  // the entire projection unevaluated, including its field metadata.
  const result = await session.db.query(
    "SELECT *, 1 / (id + $1) AS ratio FROM snapshots ORDER BY id",
    [key],
  );
  return result.rows;
}

async function updateSnapshot(session: PgSingleTripSession) {
  "use singletrip";
  const updated = await session.db.query(updateSql);
  return updated.rows;
}

function expectBoundRows(sql: string, cte: string) {
  expect(sql).not.toContain('"_st_rows"');
  expect(sql).toContain(`FROM "${cte}" q LIMIT 1`);
  expect(sql).toContain(`LEFT JOIN "${cte}" m ON false`);
  expect(sql).toContain(`FROM "${cte}" r`);
}

describe("Typed PostgreSQL projections reuse the step CTE", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE snapshots (
      id integer PRIMARY KEY, amount numeric(24,4), large bigint, instant timestamptz,
      note text, raw bytea, tags text[], attrs jsonb, visits integer DEFAULT 0
    );
    INSERT INTO snapshots (id, amount, large, instant, note, raw, tags, attrs) VALUES
      (1, 1234567890123456789.1200, 9223372036854775807, '2026-02-01 03:04:05+05',
       'adjacent)(, "text"' || chr(10) || chr(92), decode('00abff','hex'),
       ARRAY['x,y','',NULL], '{"fine":true}'),
      (2, 0.0000, 42, NULL, '', NULL, '{}', NULL),
      (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
  `);

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const sql = () => {
      expect(client.queries).toHaveLength(1);
      expect(session.metrics().roundTripsUsed).toBe(1);
      return client.queries[0]?.text ?? "";
    };
    return { session, sql };
  }

  it("streams ungated reads, preserving field OIDs, custom parsers and an empty stream", async () => {
    const ordinary = adaptNodePgPool(requirePool());
    const expected = await Promise.all([
      ordinary.query({ text: "SELECT * FROM snapshots ORDER BY id" }),
      ordinary.query({
        text: "SELECT id, amount AS value, note AS value FROM snapshots ORDER BY id",
        rowMode: "array",
        types: parser,
      }),
    ]);
    const { session, sql } = request();
    expect(await readSnapshots(session)).toStrictEqual([
      expected[0].rows,
      expected[1].rows,
      [],
    ]);
    const text = sql();
    for (const cte of ["_st_r0", "_st_r1", "_st_r2"]) {
      expectBoundRows(text, cte);
    }
    expect(text.match(/string_agg\(ROW\(/gu)).toHaveLength(3);
    expect(text).not.toContain("'rows', ARRAY(");
    const explain = await requirePool().query<{ "QUERY PLAN": string }>(
      "EXPLAIN (ANALYZE, COSTS OFF) " + text,
    );
    // Each CTE has multiple consumers, but only one producer. A redundant
    // wrapper around any of the three results would add another producer.
    const producers = explain.rows
      .map((row) => row["QUERY PLAN"].trim())
      .filter((line) => line.startsWith("CTE _st_"));
    expect(producers.sort()).toEqual(["CTE _st_r0", "CTE _st_r1", "CTE _st_r2"]);
  });

  it.each([1, -1])(
    "mixes a streamed result with a lazy JSON result for key %i",
    async (key) => {
      const { session, sql } = request();
      const rows = await gatedSnapshots(session, key);
      const expected =
        key === -1
          ? null
          : (
              await requirePool().query(
                "SELECT *, 1 / (id + $1) AS ratio FROM snapshots ORDER BY id",
                [key],
              )
            ).rows;
      expect(rows).toStrictEqual(expected);
      const text = sql();
      expectBoundRows(text, "_st_r0");
      expectBoundRows(text, "_st_r1");
      expect(text.match(/string_agg\(ROW\(/gu)).toHaveLength(1);
      expect(text).toContain(`'rows', ARRAY(SELECT ROW(r.*)::text FROM "_st_r1" r)`);
      expect(text).toContain("ELSE '[]'::json END");
    },
  );

  it.each(["ordinary", "ungated", "allowed", "denied"] as const)(
    "reuses RETURNING rows for an %s update and applies it at most once",
    async (mode) => {
      const { session, sql } = request();
      const pool = requirePool();
      await pool.query("UPDATE snapshots SET visits = 0 WHERE id = 1");
      if (mode === "allowed" || mode === "denied") {
        session.addContextGuard(
          "visible",
          pgSql`SELECT 1 WHERE ${mode === "allowed"}::boolean`,
        );
      }
      if (mode === "denied") {
        await expect(updateSnapshot(session)).rejects.toBeInstanceOf(GuardRejectedError);
      } else {
        const rows =
          mode === "ordinary"
            ? (await session.db.query(updateSql)).rows
            : await updateSnapshot(session);
        const persisted = await pool.query("SELECT * FROM snapshots WHERE id = 1");
        expect(rows).toStrictEqual(persisted.rows);
      }
      const counter = await pool.query("SELECT visits FROM snapshots WHERE id = 1");
      expect(counter.rows).toEqual([{ visits: mode === "denied" ? 0 : 1 }]);
      const text = sql();
      expectBoundRows(text, mode === "ordinary" ? "_st_s0" : "_st_w0");
      if (mode === "ungated") {
        expect(text).toContain("string_agg(ROW(");
        expect(text).not.toContain("'rows', ARRAY(");
      } else {
        expect(text).toContain("'rows', ARRAY(");
        expect(text).not.toContain("string_agg(ROW(");
      }
    },
  );
});
