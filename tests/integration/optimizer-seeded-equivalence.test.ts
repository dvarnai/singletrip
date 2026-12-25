import { deepStrictEqual } from "node:assert";
import { beforeAll, describe, expect, it } from "vitest";
import { GuardRejectedError } from "singletrip";
import {
  adaptNodePgPool,
  createPgSession,
  introspectPgSchemaMetadata,
} from "singletrip/pg";
import type { BatchOptimizerOptions } from "singletrip";
import type { PgDriverClient, PgQueryConfig } from "singletrip/pg";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

// Fixed client-generated UUIDv7s keep the SQL values reproducible across runs.
const ids = [
  "01a2ac25-719b-7329-9644-cb86d8cd5102",
  "01a2ac25-719b-732a-86dd-20f03d3f96a2",
  "01a2ac25-719b-7328-9e41-5203bc90549b",
] as const;
const missing = "ac20700f-d05e-7000-a38a-57c11d81d533";
const codes = [
  "",
  "NULL",
  "null",
  "__proto__",
  "constructor",
  " code ",
  "α",
  'v"1,\\\n$2',
  "{1,2}",
  "[1:1]={x}",
];
const { requirePool } = usePostgres(`
  CREATE TABLE labels (code text PRIMARY KEY, priority integer NOT NULL);
  CREATE TABLE offers (
    id uuid PRIMARY KEY, tenant text NOT NULL, available boolean NOT NULL,
    title text, price numeric(20,3) NOT NULL, quantity bigint NOT NULL, tags text[],
    created timestamptz NOT NULL, payload jsonb, raw bytea, UNIQUE (tenant, id)
  );
`);
let schemaMetadata: Awaited<ReturnType<typeof introspectPgSchemaMetadata>>;

beforeAll(async () => {
  const pool = requirePool();
  await pool.query(
    "INSERT INTO labels SELECT code, n FROM unnest($1::text[]) WITH ORDINALITY AS input(code,n)",
    [codes],
  );
  await pool.query(
    `INSERT INTO offers VALUES
      ($1,'east',true,$4,9007199254740993.125,9223372036854775807,
       ARRAY['x','tag,2',NULL],'2025-03-19T10:42:22Z','{"active":true}',decode('00ff10','hex')),
      ($2,'east',false,NULL,-41.000,0,ARRAY[]::text[],'2025-03-20T00:00:00Z',NULL,NULL),
      ($3,'west',true,'',0.001,-9007199254740993,NULL,
       '2024-02-29T04:30:09+03','[1,null,"x"]',decode('','hex'))`,
    [...ids, 'Žluťoučký, "A" (20%)\n\\ $1'],
  );
  schemaMetadata = await introspectPgSchemaMetadata(adaptNodePgPool(pool));
});

function setup(enabled: boolean) {
  const client = new RecordingPgClient(requirePool());
  const optimizer = {
    deduplicateExactReads: enabled,
    reusePkReadsForGuards: enabled,
    coalescePkPointLookups: enabled,
    propagateCompositeKeyPredicates: enabled,
  } satisfies Required<BatchOptimizerOptions>;
  const session = createPgSession({
    client,
    sessionOptions: { optimizer, schemaMetadata },
  });
  const dispatch = () => {
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
    return client.executedSql[0] ?? "";
  };
  return { session, dispatch };
}

// Bound CI work and print each seed in Vitest's test name for targeted reruns.
const seeds = Array.from({ length: 12 }, (_, i) => 101 + 137 * i);
const columns = [
  "id",
  "tenant",
  "available",
  "title",
  "price",
  "quantity",
  "tags",
  "created",
  "payload",
  "raw",
];
const aliases = [
  "__proto__",
  "constructor",
  "qty $2",
  "x,y",
  "First Name",
  "Δ",
  'a"b',
  "ordinality",
  "value",
  "total",
];
const custom = { getTypeParser: (oid: number) => (text: string) => [oid, text] };

function generator(seed: number) {
  let state = seed;
  const index = (size: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * size);
  };
  function shuffle<T>(values: readonly T[]) {
    const remaining = [...values];
    const output: T[] = [];
    while (remaining.length) {
      output.push(...remaining.splice(index(remaining.length), 1));
    }
    return output;
  }
  function projection(fields: readonly string[]) {
    const labels = shuffle(aliases);
    return shuffle(fields)
      .map((field, i) => {
        const label = labels[i];
        if (label === undefined) {
          throw new Error("Missing projection alias");
        }
        const source = index(2) === 0 ? field : 'o."' + field + '"';
        return source + ' AS "' + label.replaceAll('"', '""') + '"';
      })
      .join(", ");
  }
  return { index, shuffle, projection };
}

async function load(client: PgDriverClient, query: PgQueryConfig) {
  const { rows, rowCount, command } = await client.query(query);
  return { rows, rowCount, command };
}

// Vitest's strict matcher uses .constructor for class identity. Here it can
// be an ordinary SQL alias whose value is a fresh array from a type parser.
function assertSameResult(actual: unknown, expected: unknown, query: unknown) {
  try {
    deepStrictEqual(actual, expected);
  } catch (cause: unknown) {
    throw new Error(JSON.stringify(query), { cause });
  }
}

async function compareBatch(
  seed: number,
  queries: readonly PgQueryConfig[],
  admission?: PgQueryConfig,
) {
  let stage = "native pg";
  try {
    const native = new RecordingPgClient(requirePool());
    const permitted = !admission || (await native.query(admission)).rows.length > 0;
    const expected = permitted
      ? await Promise.all(queries.map((q) => load(native, q)))
      : [];
    const guards = admission ? 1 : 0;
    expect(native.queries).toHaveLength(guards + expected.length);
    for (const enabled of [false, true]) {
      stage = "optimizer enabled=" + String(enabled);
      const { session, dispatch } = setup(enabled);
      if (admission) {
        session.addContextGuard("permission:offer", {
          sql: admission.text,
          params: admission.values ?? [],
        });
      }
      const pending = queries.map((q) => load(session.db, q));
      if (permitted) {
        const actual = await Promise.all(pending);
        for (const [i, row] of actual.entries()) {
          assertSameResult(row, expected[i], queries[i]);
        }
      } else {
        await Promise.all(
          pending.map(async (call) => {
            const error: unknown = await call.catch((e: unknown) => e);
            expect(error).toBeInstanceOf(GuardRejectedError);
            expect(error).toMatchObject({ failedGuards: ["permission:offer"] });
          }),
        );
      }
      const sql = dispatch();
      const metrics = session.metrics();
      expect(metrics.logicalStatements).toBe(queries.length + guards);
      if (!enabled) {
        expect(metrics.deduplicatedStatements).toBe(0);
        expect(sql).not.toContain("_st_pk_rows");
      } else if (admission) {
        expect(sql).toContain("_st_guard_summary");
        expect(sql).toContain("_st_pk_rows");
        expect(sql).not.toContain("_st_shared_r");
        // Core shares a duplicate. The connector routes six non-null keys.
        expect(metrics.history[0]?.statementCount).toBe(queries.length);
        if (permitted) {
          expect(metrics.statementsExecuted).toBe(3);
        }
      } else {
        // One semantic group, one lexical group, one different parameter.
        expect(metrics.statementsExecuted).toBe(3);
        expect(metrics.deduplicatedStatements).toBe(queries.length - 3);
      }
    }
  } catch (cause: unknown) {
    throw new Error(`seed=${String(seed)} ${stage}`, { cause });
  }
}

function equivalentReads(seed: number): PgQueryConfig[] {
  const { index, shuffle, projection } = generator(seed);
  const fields = shuffle(columns).slice(0, 4 + index(7));
  const id = ids[seed % ids.length] ?? missing;
  const tenant = id === ids[2] ? "west" : "east";
  const select = () => "SELECT " + projection(fields) + " FROM offers AS o WHERE ";
  const leader: PgQueryConfig = {
    text: select() + "(o.id=$2 AND o.tenant=$1) LIMIT $3",
    values: [tenant, id, 1],
    ...(seed % 2 === 0 ? { rowMode: "array" } : {}),
  };
  const summary = "SELECT title, quantity::text FROM offers WHERE tenant=$1 ORDER BY id";
  return shuffle<PgQueryConfig>([
    leader,
    { ...leader, types: custom },
    {
      text: select() + "tenant=$2 AND id IN ($1,$1) LIMIT 1",
      values: [id, tenant],
      rowMode: "array",
    },
    {
      text: select() + "o.id=ANY($1) AND tenant=$2 LIMIT $3",
      values: [[id, id], tenant, 1],
      types: custom,
    },
    { text: summary, values: [tenant] },
    {
      text: summary.replace(" FROM ", "\n  FROM ") + ";",
      values: [tenant],
      types: custom,
    },
    { text: summary, values: [tenant === "east" ? "west" : "east"] },
  ]);
}

function pointLookups(seed: number) {
  const { index, shuffle, projection } = generator(seed);
  const keys = [...ids, ids[0].toUpperCase(), ids[1].replaceAll("-", ""), missing, null];
  const queries = keys.map((key, i): PgQueryConfig => ({
    text:
      "SELECT " +
      (i === 0 ? "*" : projection(shuffle(columns).slice(0, 1 + index(columns.length)))) +
      " FROM offers o WHERE o.id=$1",
    values: [key],
    ...(i % 2 === 0 ? { rowMode: "array" } : {}),
    ...(i % 3 === 0 ? { types: custom } : {}),
  }));
  const duplicate = queries[1];
  if (!duplicate) {
    throw new Error("Missing duplicate lookup");
  }
  return shuffle([...queries, { ...duplicate, types: custom }]);
}

function textReads(seed: number) {
  const { shuffle, index } = generator(seed);
  const points = codes.map((code): PgQueryConfig => ({
    text: "SELECT code, priority FROM labels WHERE code=$1",
    values: [code],
    ...(index(2) === 0 ? { rowMode: "array" } : {}),
  }));
  const list = shuffle([...codes, null, "NULL", "absent"]);
  const placeholders = list.map((_, i) => "$" + String(i + 1));
  return shuffle<PgQueryConfig>([
    ...points,
    {
      text:
        "SELECT priority, code AS name FROM labels WHERE code IN (" +
        placeholders.join(", ") +
        ")",
      values: list,
    },
    {
      text: "SELECT code, priority FROM labels WHERE code=ANY($1)",
      values: [shuffle([...codes, null, "absent"])],
      rowMode: "array",
    },
  ]);
}

async function loadLabels(client: PgDriverClient, queries: readonly PgQueryConfig[]) {
  return Promise.all(
    queries.map(async (query) => {
      const result = await load(client, query);
      // IN and ANY have no guaranteed row order. Keep the order of callers
      // and columns, and compare the rows within each result as a multiset.
      return { ...result, rows: result.rows.map((row) => JSON.stringify(row)).sort() };
    }),
  );
}

describe("Optimizer equivalence on PostgreSQL 16", () => {
  it.each(seeds)("preserves reordered and repeated reads, seed=%i", async (seed) => {
    await compareBatch(seed, equivalentReads(seed));
  });

  it.each(seeds)(
    "keeps text keys distinct in point and set reads, seed=%i",
    async (seed) => {
      const queries = textReads(seed);
      const native = new RecordingPgClient(requirePool());
      const expected = await loadLabels(native, queries);
      expect(native.queries).toHaveLength(queries.length);
      for (const enabled of [false, true]) {
        const { session, dispatch } = setup(enabled);
        const result = await loadLabels(session.db, queries);
        for (const [index, entry] of result.entries()) {
          assertSameResult(entry, expected[index], { enabled, query: queries[index] });
        }
        const sql = dispatch();
        expect(sql.includes("_st_pk_rows")).toBe(enabled);
        // One merged lookup, two scalar array-like keys and one shared set.
        expect(session.metrics().statementsExecuted).toBe(enabled ? 4 : queries.length);
      }
    },
  );

  it.each(seeds)(
    "routes equivalent UUIDs behind a context guard, seed=%i",
    async (seed) => {
      const admission = {
        text: "SELECT 1 FROM offers WHERE id=$1 AND available=$2",
        values: [seed % 4 === 0 ? missing : ids[0], seed % 2 === 1],
      };
      await compareBatch(seed, pointLookups(seed), admission);
    },
  );

  it.each(seeds)(
    "reuses one projected PK row for explicit guards, seed=%i",
    async (seed) => {
      const { index, shuffle, projection } = generator(seed);
      const id = seed % 4 === 0 ? missing : (ids[index(ids.length)] ?? missing);
      const optional = columns.filter(
        (name) => name !== "available" && name !== "tenant",
      );
      const fields = [
        "available",
        "tenant",
        ...shuffle(optional).slice(0, 1 + index(optional.length)),
      ];
      const read: PgQueryConfig = {
        text: "SELECT " + projection(fields) + " FROM offers o WHERE o.id=$1",
        values: [id],
        ...(index(2) === 1 ? { rowMode: "array" } : {}),
        ...(index(2) === 1 ? { types: custom } : {}),
      };
      const available = id !== ids[1];
      const checks = {
        available: {
          sql: "SELECT 1 FROM offers WHERE id=$2 AND available=$1",
          params: [seed % 2 === 0 ? !available : available, id],
        },
        tenant: {
          sql: "SELECT 1 FROM offers WHERE tenant=$1 AND id=$2",
          params: [id === ids[2] ? "west" : "east", id],
        },
      };
      const native = new RecordingPgClient(requirePool());
      const failures: string[] = [];
      for (const [name, q] of Object.entries(checks)) {
        const result = await native.query({ text: q.sql, values: q.params });
        if (!result.rows.length) {
          failures.push(name);
        }
      }
      const data = await load(native, read);
      expect(native.queries).toHaveLength(3);
      const expected = failures.length
        ? { ok: false, failedGuards: failures }
        : { ok: true, data };
      for (const enabled of [false, true]) {
        const { session, dispatch } = setup(enabled);
        const result = await session.readWithGuards(checks, () => load(session.db, read));
        assertSameResult(result, expected, { read, checks, enabled });
        expect(dispatch().includes("_st_shared_r")).toBe(enabled);
      }
    },
  );

  it("does not use one arbitrary LIMIT 1 row to answer different existence checks", async () => {
    const native = new RecordingPgClient(requirePool());
    const read = {
      text: "SELECT id FROM offers WHERE tenant=$1 LIMIT 1",
      values: ["east"],
    };
    const guard = (id: string) => ({
      sql: "SELECT 1 FROM offers WHERE tenant=$1 AND id=$2",
      params: ["east", id],
    });
    const guards = { first: guard(ids[0]), second: guard(ids[1]) };
    const expected = await Promise.all(
      Object.values(guards).map(
        async (query) =>
          (await native.query({ text: query.sql, values: query.params })).rows.length > 0,
      ),
    );
    const result = await native.query(read);
    expect(native.queries).toHaveLength(3);
    expect(expected).toEqual([true, true]);
    expect(result.rows).toHaveLength(1);
    for (const enabled of [false, true]) {
      const { session, dispatch } = setup(enabled);
      const outcome = await session.readWithGuards(
        guards,
        async () => (await session.db.query(read)).rows.length,
      );
      expect(outcome).toEqual({ ok: true, data: result.rows.length });
      expect(dispatch()).not.toContain("_st_shared_r");
    }
  });
});
