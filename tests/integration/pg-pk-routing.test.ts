import { describe, expect, it } from "vitest";
import { adaptNodePgPool, createPgSession } from "../../src/connectors/pg/index.ts";
import type { PgQueryConfig } from "../../src/connectors/pg/index.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const uuid = "ac20700f-d05e-7000-a38a-57c11d81d532";
const absent = "ac20700f-d05e-7000-a38a-57c11d81d533";
const ddl = `
  CREATE EXTENSION citext;
  CREATE TABLE as_uuid (id uuid PRIMARY KEY, label text);
  CREATE TABLE as_price (id numeric(12,2) PRIMARY KEY, label text);
  CREATE TABLE as_int (id integer PRIMARY KEY, label text);
  CREATE TABLE as_citext (id citext PRIMARY KEY, label text);
  CREATE TABLE as_varchar (id varchar(12) PRIMARY KEY, label text);
  CREATE TABLE as_text (id text PRIMARY KEY, label text);
  CREATE TABLE as_fixed (id char(12) PRIMARY KEY, label text);
  CREATE TABLE as_array (id integer[] PRIMARY KEY, label text);
  INSERT INTO as_uuid VALUES ('${uuid}', 'uuid');
  INSERT INTO as_price VALUES (1.00, 'one'), (2.50, null);
  INSERT INTO as_int VALUES (1, 'one'), (2, null);
  INSERT INTO as_citext VALUES ('Word', 'case insensitive');
  INSERT INTO as_varchar VALUES ('Word', 'mixed'), ('WORD', 'upper');
  INSERT INTO as_text SELECT * FROM as_varchar;
  INSERT INTO as_fixed VALUES ('Word', 'padded');
  INSERT INTO as_array VALUES ('{1}', 'one'), ('{2}', 'two');
`;

describe("PostgreSQL key equality and projection routing", () => {
  const { requirePool } = usePostgres(ddl);

  async function compare(
    tableName: string,
    queries: readonly PgQueryConfig[],
    deduplicateExactReads = false,
  ) {
    const pool = requirePool();
    const ordinary = adaptNodePgPool(pool);
    const expected = await Promise.all(queries.map((q) => ordinary.query(q)));
    const client = new RecordingPgClient(pool);
    const session = createPgSession({
      client,
      sessionOptions: {
        optimizer: { deduplicateExactReads },
        schemaMetadata: {
          [tableName]: { tableName, primaryKey: ["id"], columns: ["id", "label"] },
        },
      },
    });
    const actual = await Promise.all(queries.map((q) => session.db.query(q)));
    const rows = actual.map((r) => r.rows);
    expect(rows).toStrictEqual(expected.map((r) => r.rows));
    expect(client.queries).toHaveLength(1);
    const dispatch = client.queries[0];
    if (!dispatch) {
      throw new Error("Missing physical query");
    }
    const metrics = session.metrics();
    expect(metrics.roundTripsUsed).toBe(1);
    expect(metrics.logicalStatements).toBe(queries.length);
    return { rows, dispatch, metrics };
  }

  it.each([
    ["as_uuid", [uuid.toUpperCase(), absent, uuid.replaceAll("-", ""), uuid]],
    ["as_price", ["1", "2.5", "1.00001", "01.00", "1"]],
    ["as_int", ["0002", "7", "+1", " 1", "0002"]],
    ["as_citext", ["word", "missing", "WORD", "Word"]],
    ["as_varchar", ["word", "WORD", "Word", "missing"]],
    ["as_text", ["word", "WORD", "Word", "missing"]],
    ["as_fixed", ["Word", "Word  ", "WORD", "Missing"]],
  ] as const)(
    "uses database equality for %s with one table scan",
    async (table, keys) => {
      const queries = keys.map((id, i) => ({
        text:
          i % 2 === 0
            ? `SELECT label AS "ordinality", id AS key FROM ${table} WHERE id = $1`
            : `SELECT id, label FROM ${table} WHERE id = $1`,
        values: [id],
        ...(i % 2 === 0 ? {} : { rowMode: "array" as const }),
      }));
      const { metrics, dispatch } = await compare(table, queries);
      expect(metrics.deduplicatedStatements).toBe(queries.length - 1);
      expect(dispatch.text).toContain("= ANY($1)");
      const plan = await requirePool().query<{ "QUERY PLAN": string }>(
        "EXPLAIN (ANALYZE, COSTS OFF) " + dispatch.text,
        [...dispatch.values],
      );
      const scans = plan.rows.filter((row) =>
        row["QUERY PLAN"].includes(" on " + table + " "),
      );
      expect(scans).toHaveLength(1);
      expect(scans[0]?.["QUERY PLAN"]).toContain("loops=1");
    },
  );

  it("uses the only matched row even when no projection requests its key", async () => {
    const { metrics, dispatch } = await compare("as_price", [
      { text: "SELECT label FROM as_price WHERE id = $1", values: [1] },
      { text: "SELECT label AS name FROM as_price WHERE id = $1", values: [1] },
    ]);
    expect(metrics.deduplicatedStatements).toBe(1);
    expect(dispatch.values).toEqual([1]);
  });

  it("keeps null keys and other reads in position and parses only the requested fields", async () => {
    const text = "SELECT label FROM as_price WHERE id = $1";
    const types = {
      getTypeParser: (oid: number) => (v: string) => String(oid) + ":" + v,
    };
    const { metrics, rows } = await compare("as_price", [
      { text, values: [null] },
      { text, values: ["2.5"] },
      { text: "SELECT 10 AS unrelated" },
      {
        text: "SELECT * FROM as_price WHERE id = $1",
        values: ["1"],
        types,
        rowMode: "array",
      },
      { text, values: ["1.0"] },
      { text, values: ["9.9"] },
    ]);
    expect(rows).toStrictEqual([
      [],
      [{ label: null }],
      [{ unrelated: 10 }],
      [["1700:1.00", "25:one"]],
      [{ label: "one" }],
      [],
    ]);
    expect(metrics.deduplicatedStatements).toBe(3);
  });

  it("preserves PostgreSQL array keys supplied as array literals", async () => {
    const text = "SELECT label FROM as_array WHERE id = $1";
    await compare(
      "as_array",
      ["{1}", " [1:1]={2}"].map((id) => ({ text, values: [id] })),
    );
  });

  it.each(["array", "object"] as const)(
    "preserves __proto__ from a %s Pass 1 leader",
    async (mode) => {
      const { rows, metrics } = await compare(
        "as_int",
        [
          {
            text: "SELECT id, label AS original FROM as_int WHERE id = $1",
            values: [1],
            ...(mode === "array" ? { rowMode: mode } : {}),
          },
          {
            text: 'SELECT label AS "__proto__", id FROM as_int WHERE id = $1',
            values: [1],
          },
        ],
        true,
      );
      expect(metrics.deduplicatedStatements).toBe(1);
      expect(rows[1]).toStrictEqual([{ ["__proto__"]: "one", id: 1 }]);
    },
  );

  it("preserves __proto__ on a direct object leader and in merged Pass 3 results", async () => {
    const text = 'SELECT label AS "__proto__" FROM as_int WHERE id = $1';
    const direct = await compare(
      "as_int",
      [
        { text, values: [1] },
        { text: "SELECT label FROM as_int WHERE id = $1", values: [1], rowMode: "array" },
      ],
      true,
    );
    expect(direct.rows).toStrictEqual([[{ ["__proto__"]: "one" }], [["one"]]]);
    const merged = await compare("as_int", [
      { text, values: [1] },
      { text, values: [2] },
    ]);
    expect(merged.rows).toStrictEqual([
      [{ ["__proto__"]: "one" }],
      [{ ["__proto__"]: null }],
    ]);
    for (const [row] of merged.rows) {
      expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    }
  });
});
