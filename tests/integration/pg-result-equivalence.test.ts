import { describe, expect, it } from "vitest";
import { createPgSession } from "../../src/connectors/pg/index.ts";
import type { PgSingleTripSession } from "singletrip/pg";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const typedSql = `SELECT 42::bigint AS small, 9223372036854775807::bigint AS large,
  12.50::numeric AS amount, TIMESTAMPTZ '2022-01-03 04:05:06.789+03' AS stamp,
  DATE '2023-02-01' AS day, true AS flag, decode('00abff','hex') AS bytes,
  ARRAY[1,NULL,3] AS ids, ARRAY[DATE '2020-01-01',NULL] AS days,
  '{"n":1, "s":"hello"}'::json AS obj, '[true, null]'::jsonb AS arr,
  $1::text AS escaped, NULL::text AS missing, '' AS empty`;
const special = ' ((two, "quotes" \\\\ and a newline\n)) ';

async function annotatedCall(
  session: PgSingleTripSession,
  describeId: (id: number) => Promise<string>,
) {
  "use singletrip";
  const label = await /* @singletrip-replayable */ describeId(1);
  const result = await session.db.query("SELECT id FROM read_values WHERE id = $1", [1]);
  return { label, rows: result.rows };
}

async function emitAfterRead(
  session: PgSingleTripSession,
  emit: (id: number) => Promise<void>,
) {
  "use singletrip";
  const result = await session.db.query<{ id: number }>(
    "SELECT id FROM read_values WHERE id = 1",
  );
  /* @singletrip-barrier */
  await emit(result.rows[0]?.id ?? 0);
  return result.rows;
}

describe("PostgreSQL result equivalence", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE read_values (id integer PRIMARY KEY, price numeric);
    INSERT INTO read_values VALUES (1, 1.20), (2, 2.50), (3, NULL);
    CREATE SCHEMA other;
    CREATE TABLE other.read_values AS SELECT 1 AS id, 42::numeric AS price;
  `);

  function setup(deduplicateExactReads = true, coalescePkPointLookups = false) {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({
      client,
      sessionOptions: {
        optimizer: { deduplicateExactReads, coalescePkPointLookups },
        schemaMetadata: { read_values: { tableName: "read_values", primaryKey: ["id"] } },
      },
    });
    return { client, session, db: session.db };
  }

  it("runs an opted-in async helper on both passes while dispatching SQL once", async () => {
    const { client, session } = setup();
    const calls: number[] = [];
    const result = await annotatedCall(session, (id) => {
      calls.push(id);
      return Promise.resolve("item " + String(id));
    });
    expect(result).toEqual({ label: "item 1", rows: [{ id: 1 }] });
    expect(calls).toEqual([1, 1]);
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("runs a trailing barrier only once and keeps the default one-trip budget", async () => {
    const { client, session } = setup();
    const sent: number[] = [];
    const rows = await emitAfterRead(session, (id) => {
      sent.push(id);
      return Promise.resolve();
    });
    expect(rows).toEqual([{ id: 1 }]);
    expect(sent).toEqual([1]);
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it.each([
    [false, 2, 3],
    [false, 3, 2],
    [true, 2, 3],
    [true, 3, 2],
  ] as const)(
    "keeps mixed IN lists distinct with deduplication %s in order %i, %i",
    async (deduplicate, first, second) => {
      const { client, session, db } = setup(deduplicate);
      const queries = [first, second].map(
        (id) => "SELECT id FROM read_values WHERE id IN ($1, " + String(id) + ")",
      );
      const expected = await Promise.all(
        queries.map((sql) => requirePool().query<{ id: number }>(sql, [1])),
      );
      const actual = await Promise.all(
        queries.map((sql) => db.query<{ id: number }>(sql, [1])),
      );
      const sortedIds = (rowset: { readonly rows: readonly { id: number }[] }) =>
        rowset.rows.map((row) => row.id).sort((a, b) => a - b);
      expect(actual.map(sortedIds)).toEqual(expected.map(sortedIds));
      expect(client.queries).toHaveLength(1);
      expect(session.metrics().deduplicatedStatements).toBe(0);
    },
  );

  it("still shares fully parameterized sets and remaps aliases", async () => {
    const { client, session, db } = setup();
    const [left, right] = await Promise.all([
      db.query("SELECT id FROM read_values WHERE id IN ($1, $2)", [1, 2]),
      db.query("SELECT id AS n FROM read_values WHERE id IN ($1, $2, $3)", [2, 1, 1]),
    ]);
    expect(left.rows).toHaveLength(2);
    expect(right.rows).toEqual(expect.arrayContaining([{ n: 1 }, { n: 2 }]));
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().deduplicatedStatements).toBe(1);
  });

  it("never substitutes a constant, an explicitly cast predicate or a different schema", async () => {
    const { client, session, db } = setup(true, true);
    const queries = [
      "SELECT 1 FROM read_values WHERE id = $1",
      "SELECT true FROM read_values WHERE id = $1",
      "SELECT price FROM read_values WHERE id = $1",
      "SELECT price FROM other.read_values WHERE id = $1",
      "SELECT id FROM read_values WHERE id = ANY($1::numeric[])",
      "SELECT id FROM read_values WHERE id = ANY($1::real[])",
    ];
    const params = (idx: number): unknown[] => (idx < 4 ? [1] : [["1.000000001"]]);
    const expected = await Promise.all(
      queries.map((sql, i) =>
        requirePool().query<Record<string, unknown>>(sql, params(i)),
      ),
    );
    const actual = await Promise.all(queries.map((sql, i) => db.query(sql, params(i))));
    expect(actual.map((r) => r.rows)).toStrictEqual(expected.map((r) => r.rows));
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().deduplicatedStatements).toBe(0);
  });

  it("preserves native pg values alone and alongside a different query", async () => {
    const reference = await requirePool().query(typedSql, [special]);
    const first = setup();
    const single = await first.db.query(typedSql, [special]);
    expect(single.rows).toStrictEqual(reference.rows);
    expect(first.client.queries).toHaveLength(1);
    const { client, db } = setup();
    const [actual, zero] = await Promise.all([
      db.query(typedSql, [special]),
      db.query("SELECT id FROM read_values WHERE false"),
    ]);
    expect(actual.rows).toStrictEqual(reference.rows);
    expect(zero.rows).toEqual([]);
    expect(client.queries).toHaveLength(1);
  });

  it.each(["array", "object"] as const)(
    "reads adjacent records with quoted delimiters and embedded newlines in %s mode",
    async (mode) => {
      const values = [
        [
          null,
          "",
          ")",
          "a)(b",
          ")(\n",
          "\r\ncomma,space",
          '"quoted"',
          "\\\\",
          "🙂雪",
          "wide".repeat(4096),
          special,
        ],
      ];
      const query = {
        text: 'SELECT n, v AS "two\nlines", v AS copy, null::text AS blank FROM unnest($1::text[]) WITH ORDINALITY AS data(v, n) ORDER BY n',
        values,
        ...(mode === "array" ? { rowMode: mode } : {}),
      };
      const reference = await requirePool().query(query);
      const { client, db } = setup();
      const [result, empty, zeroColumns] = await Promise.all([
        db.query(query),
        db.query("SELECT NULL AS value WHERE false"),
        db.query("SELECT FROM generate_series(1,2)"),
      ]);
      expect(result.rows).toStrictEqual(reference.rows);
      expect(empty.rows).toStrictEqual([]);
      expect(zeroColumns.rows).toStrictEqual([{}, {}]);
      expect(client.queries).toHaveLength(1);
      expect(client.queries[0]?.text).toContain("string_agg(ROW(");
    },
  );

  it("preserves duplicate names and nulls by position in array mode", async () => {
    const config = {
      text: typedSql + ", 99 AS small, NULL::integer AS ids",
      values: [special],
      rowMode: "array" as const,
    };
    const expected = await requirePool().query(config);
    const { client, db } = setup();
    const [actual] = await Promise.all([db.query(config), db.query("SELECT 1")]);
    expect(actual.rows).toStrictEqual(expected.rows);
    expect(client.queries).toHaveLength(1);
  });

  it.each([false, true])(
    "applies each caller's parsers after sharing the result, with a neighbor %s",
    async (neighbor) => {
      const { client, db, session } = setup();
      const text = "SELECT price, id FROM read_values WHERE id = $1";
      const values = [1];
      const types = {
        getTypeParser: (oid: number) => (v: string) => String(oid) + "=" + v,
      };
      const [custom, normal, tuple] = await Promise.all([
        db.query({ text, values, types }),
        db.query(text, values),
        db.query({
          text: "SELECT id, price FROM read_values WHERE id = $1",
          values,
          rowMode: "array",
        }),
        neighbor ? db.query("SELECT 3") : Promise.resolve(),
      ]);
      expect(custom.rows).toEqual([{ price: "1700=1.20", id: "23=1" }]);
      expect(normal.rows).toEqual([{ price: "1.20", id: 1 }]);
      expect(tuple.rows).toEqual([[1, "1.20"]]);
      expect(client.queries).toHaveLength(1);
      expect(session.metrics().deduplicatedStatements).toBe(2);
    },
  );

  it("keeps per-caller parsers in a coalesced PK scan and routes missing keys", async () => {
    const { client, db, session } = setup(true, true);
    const text = "SELECT price FROM read_values WHERE id = $1";
    const types = { getTypeParser: () => (v: string) => Number(v) };
    const [one, two, missing] = await Promise.all([
      db.query(text, [1]),
      db.query({ text, values: [2], rowMode: "array", types }),
      db.query(text, [4]),
    ]);
    expect(one.rows).toEqual([{ price: "1.20" }]);
    expect(two.rows).toEqual([[2.5]]);
    expect(missing.rows).toEqual([]);
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().deduplicatedStatements).toBe(2);
  });

  it.each([false, true])(
    "isolates a throwing parser from other callers, failing first %s",
    async (first) => {
      const { client, db, session } = setup();
      const text = "SELECT price FROM read_values WHERE id = $1";
      const error = new Error("bad parser");
      const fail = () =>
        db.query({
          text,
          values: [1],
          types: {
            getTypeParser: () => () => {
              throw error;
            },
          },
        });
      const read = () => db.query(text, [1]);
      const results = await Promise.allSettled(
        first ? [fail(), read()] : [read(), fail()],
      );
      expect(results[first ? 0 : 1]).toEqual({ status: "rejected", reason: error });
      expect(results[first ? 1 : 0]).toMatchObject({
        status: "fulfilled",
        value: { rows: [{ price: "1.20" }] },
      });
      expect(client.queries).toHaveLength(1);
      expect(session.metrics().deduplicatedStatements).toBe(1);
    },
  );

  it("retains driver types in raw RETURNING projections", async () => {
    const { client, db } = setup();
    const result = await db.query(
      "UPDATE read_values SET price = price WHERE id = 1 RETURNING price, id::bigint",
    );
    expect(result.rows).toStrictEqual([{ price: "1.20", id: "1" }]);
    expect(client.queries).toHaveLength(1);
  });
});
