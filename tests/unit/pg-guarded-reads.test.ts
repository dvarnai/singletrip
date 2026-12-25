import { describe, expect, it } from "vitest";
import {
  assertPgAutomaticSelect,
  assertPgGuardedReads,
} from "../../src/connectors/pg/pg-guarded-reads.ts";
import { UnsupportedCapabilityError } from "../../src/core/errors/unsupported-capability-error.ts";
import type { CompiledQueryPayload } from "../../src/core/types/compiled-query-payload.ts";
import type { ReadBatchItem } from "../../src/core/types/read-batch-item.ts";

const probe = { sql: "SELECT 1", params: [] };
const guard = (query: CompiledQueryPayload = probe) => ({ name: "auth", query });
const read = (payload: CompiledQueryPayload = probe): ReadBatchItem => ({
  label: "load",
  payload,
  decodeRows: (rows) => rows,
});

function rejectInBothPositions(query: CompiledQueryPayload) {
  expect(() => {
    assertPgGuardedReads([guard(), guard(query)], [read()]);
  }).toThrow(UnsupportedCapabilityError);
  expect(() => {
    assertPgGuardedReads([guard()], [read(), read(query)]);
  }).toThrow(UnsupportedCapabilityError);
}

describe("Automatic PostgreSQL guards on ordinary reads", () => {
  it("supports joins, expressions, aggregates, nested reads and typed binds", () => {
    const guards = [
      guard({
        sql: "SELECT 1 FROM members m WHERE m.user_id=ANY($1::uuid[]) AND EXISTS (SELECT 1 FROM orgs o WHERE o.id=m.org_id AND o.id=$2::uuid)",
        params: [["m"], "o"],
      }),
    ];
    assertPgGuardedReads(guards, [
      read({
        sql: 'SELECT o.id, count(*)::int AS "total", MAX(t.amount)/$1 AS average, now() FROM "app"."orders" o JOIN transactions t ON t.id=o.id WHERE t.id IN ($2, $3) GROUP BY o.id ORDER BY total DESC LIMIT $4 OFFSET $5;',
        params: [2, 1, 3, 5, 0],
      }),
      read({
        sql: 'select "users"."id", "users_posts"."data" as "posts" from "users" "users" left join lateral (select coalesce(json_agg(json_build_array("posts"."id", "posts"."title")), \'[]\'::json) as "data" from "posts" where "posts"."user_id" = "users"."id") "users_posts" on true where "users"."id" = $1 limit $2',
        params: ["id", 1],
      }),
      read({
        sql: "SELECT array[1,2], tags[1], attrs->>'name' || $1 FROM jobs WHERE tags && $2::text[] AND attrs @> $3::jsonb AND letter ~* $1",
        params: ["a", ["a"], "{}"],
      }),
    ]);
  });

  it("keeps literal text, quoted names and ordinary uses of function names inert", () => {
    const payload = {
      sql: 'SELECT nextval, set_config, pg_advisory_lock, "for", "up""date", "$1;" FROM t WHERE marker=\'_st_r0; -- FOR UPDATE $2 O\'\'Brien\' AND id=$1',
      params: [4],
    };
    assertPgGuardedReads([guard(payload)], [read(payload)]);
  });

  it.each([
    "",
    "SELECT",
    "SELECT ;",
    "TABLE t",
    "VALUES (1)",
    "SHOW search_path",
    "BEGIN",
    "COMMIT",
    "SET search_path=public",
    "CALL refresh()",
    "COPY t TO STDOUT",
    "INSERT INTO users (id) VALUES (1)",
    "DELETE FROM jobs RETURNING *",
    "WITH input AS (SELECT 1) SELECT * FROM input",
    "WITH changed AS (UPDATE jobs SET flag=true RETURNING *) SELECT * FROM changed",
    "SELECT 1 INTO temp_table",
    "SELECT * FROM jobs FOR UPDATE OF jobs NOWAIT",
    "SELECT * FROM jobs FOR KEY SHARE SKIP LOCKED",
    "SELECT EXISTS(SELECT 1 FROM jobs FOR SHARE)",
    "SELECT * FROM (SELECT * FROM jobs FOR NO KEY UPDATE) x",
    "SELECT 1; SELECT 1",
    "SELECT 1;;",
    "SELECT 1) UNION SELECT (1",
    "SELECT ((1)",
    "SELECT ARRAY[1,2)",
    "SELECT ARRAY[(1])",
    "SELECT ARRAY[1,2",
    "SELECT 1 -- tail",
    "SELECT /* comment */ 1",
    "SELECT 1/* nested /* block */ */",
    "SELECT 1 /*",
    "SELECT 1\0;DELETE FROM jobs",
    "SELECT '\ud800'",
    "SELECT * FROM _st_g0",
    'SELECT * FROM "_st_guard_summary"',
    'SELECT 1 AS "_St_R0"',
    'SELECT EXISTS (SELECT 1 FROM "_st_s0")',
    'SELECT 1 AS ""',
    'SELECT 1 AS "unterminated""',
    "SELECT 'bad''",
    'SELECT 1 AS "' + "á".repeat(32) + '"',
    "SELECT 1 AS " + "x".repeat(64),
    "SELECT $$literal$$",
    "SELECT $quote$literal$quote$",
    "SELECT E'escaped'",
    "SELECT B'1'",
    "SELECT X'FF'",
    "SELECT N'quoted'",
    "SELECT 'back\\slash'",
    'SELECT * FROM U&"\\005fst_s0"',
    "SELECT U&'escaped'",
    "SELECT pg_catalog.set_config('role','admin',false)",
    "SELECT SETVAL('seq', 1)",
    "SELECT nextval('seq')",
    "SELECT pg_catalog.\"pg_notify\"('topic', 'body')",
    'SELECT "pg_advisory_lock"(42)',
    "SELECT pg_try_advisory_xact_lock_shared(42)",
    "SELECT EXISTS(SELECT pg_advisory_unlock_all())",
    "SELECT pg_terminate_backend(1)",
  ])("rejects unsafe or unsupported queries in either position %#", (sql) => {
    rejectInBothPositions({ sql, params: [] });
  });

  it.each([
    ["SELECT $0", [1]],
    ["SELECT $01", [1]],
    ["SELECT $1bad", [1]],
    ["SELECT $2", [1, 2]],
    ["SELECT $1, $3", [1, 2]],
    ["SELECT '$1'", [1]],
    ['SELECT "$1"', [1]],
    ["SELECT $1", new Array<number>(1)],
    ["SELECT $1", [1, 2]],
    ["SELECT $1", []],
  ] as const)("checks all placeholders before optimization, case %#", (sql, params) => {
    rejectInBothPositions({ sql, params });
  });

  it("checks guards and original uncoalesced reads against PostgreSQL's bind limit", () => {
    const parameters = Array.from({ length: 65_533 }, (_, i) => i + 1);
    const bulk = read({
      sql:
        "SELECT 1 WHERE 1 IN (" + parameters.map((n) => "$" + String(n)).join(", ") + ")",
      params: parameters,
    });
    const one = { sql: "SELECT $1::int, $1::int", params: [2] };
    assertPgGuardedReads([guard(one)], [read(one), bulk]);
    expect(() => {
      assertPgGuardedReads([guard(one)], [read(one), bulk, read(one)]);
    }).toThrow(/65535/u);
  });

  it("uses separate limits for guard arguments and read projections", () => {
    const guards = Array.from({ length: 100 }, () => guard());
    const reads = Array.from({ length: 1_662 }, () => read());
    assertPgGuardedReads(guards, reads);
    expect(() => {
      assertPgGuardedReads([...guards, guard()], reads);
    }).toThrow(/100 guards/u);
    expect(() => {
      assertPgGuardedReads(guards, [...reads, read()]);
    }).toThrow(/1662 guarded reads/u);
    expect(() => {
      assertPgGuardedReads([], reads);
    }).toThrow(UnsupportedCapabilityError);
    expect(() => {
      assertPgGuardedReads(guards, []);
    }).toThrow(UnsupportedCapabilityError);
  });

  it("keeps the previous write-guard token set separate", () => {
    const arrays = { sql: "SELECT 1 WHERE id=ANY($1::uuid[])", params: [["id"]] };
    assertPgAutomaticSelect(arrays, "guarded-read");
    expect(() => {
      assertPgAutomaticSelect(arrays, "guarded-write");
    }).toThrow(UnsupportedCapabilityError);
  });
});
