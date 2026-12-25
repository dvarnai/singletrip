import { describe, expect, it } from "vitest";
import { pgBulkInsert } from "../../src/connectors/pg/pg-bulk-insert.ts";
import {
  guardPgDirectWrite,
  guardPgDirectWrites,
} from "../../src/connectors/pg/pg-guarded-write.ts";
import { offsetPgParameters } from "../../src/connectors/pg/pg-parameter-rewriter.ts";
import { describePgStatement } from "../../src/connectors/pg/pg-sql-classifier.ts";
import { UnsupportedCapabilityError } from "../../src/core/errors/unsupported-capability-error.ts";
import type { MutationStepSpec } from "../../src/core/types/mutation-step-spec.ts";

const guard = '(SELECT "all_passed" FROM "_st_guard_summary")';

function step(sql: string, params: readonly unknown[] = []): MutationStepSpec {
  const { command, hasReturning } = describePgStatement(sql);
  return {
    name: "direct",
    kind: command === "DELETE" ? "delete" : command === "UPDATE" ? "update" : "insert",
    unguardedQuery: { sql, params },
    hasReturning,
    columnCastModes: [],
    buildGuardedQuery() {
      throw new Error("Never delegate a direct write to a guarded builder");
    },
    decodeRows: (rows) => rows,
  };
}

describe("Guarding direct PostgreSQL writes", () => {
  it("uses the same parsed text for each target check and guard rewrite", () => {
    let reads = 0;
    const direct = step("INSERT INTO jobs (id) VALUES ($1)", [2]);
    const observed = {
      ...direct,
      unguardedQuery: {
        get sql() {
          reads++;
          return direct.unguardedQuery.sql;
        },
        params: direct.unguardedQuery.params,
      },
    };
    const group = guardPgDirectWrites(
      [
        observed,
        step("INSERT INTO jobs (id) VALUES (3)"),
        step("DELETE FROM stock WHERE id=2"),
      ],
      guard,
    );
    expect(reads).toBe(1);
    expect(group.map((query) => query.sql)).toEqual([
      'INSERT INTO "jobs" ("id") SELECT $1 WHERE (' + guard + ")",
      'INSERT INTO "jobs" ("id") SELECT 3 WHERE (' + guard + ")",
      "DELETE FROM stock WHERE (id=2) AND (" + guard + ")",
    ]);
    expect(group[0]?.params).toBe(direct.unguardedQuery.params);
  });

  it("rejects overlapping guarded update targets and oversized combined binds", () => {
    const update = step("UPDATE app.stock SET n=n-1 WHERE id=$1", [2]);
    expect(() =>
      guardPgDirectWrites([update, step('DELETE FROM "stock" WHERE id=3')], guard),
    ).toThrow(/share a target/u);
    expect(() =>
      guardPgDirectWrites(
        [update, step("INSERT INTO logs (id) VALUES ($1)", new Array<number>(65_535))],
        guard,
      ),
    ).toThrow(/65535/u);
  });

  it("wraps only the validated UPDATE condition before RETURNING", () => {
    const params = [1, "id"];
    const prefix = 'UPDATE "whe""re(" SET "n" = "whe""re("."n" - $1 WHERE';
    const condition = '("id"=$2::uuid AND "returning"=\'WHERE) RETURNING $9\')';
    const suffix = 'RETURNING "n" AS "n (total)"';
    const query = guardPgDirectWrite(
      step(prefix + " \n" + condition + "\t" + suffix + " ; ", params),
      guard,
    );
    expect(query.params).toBe(params);
    expect(query.sql).toBe(prefix + " (" + condition + ") AND (" + guard + ") " + suffix);
    const shifted = offsetPgParameters(query.sql, 4);
    expect(shifted).toContain('- $5 WHERE (("id"=$6::uuid');
    expect(shifted).toContain("WHERE) RETURNING $9");
  });

  it("gates the complete DELETE predicate without requiring RETURNING", () => {
    const query = guardPgDirectWrite(
      step(
        "delete from jobs where(id=$1 and status='; -- $9') and finished is null;",
        [3],
      ),
      guard,
    );
    expect(query.sql).toBe(
      "delete from jobs where ((id=$1 and status='; -- $9') and finished is null) AND (" +
        guard +
        ")",
    );
  });

  it("canonicalizes unquoted names while preserving quoted text and literal DEFAULT strings", () => {
    const query = guardPgDirectWrite(
      step(
        'insert INTO APP."logs)(, "" WHERE" ("msg)", Id, "n, (", "x") VALUES (\'DEFAULT\', $1, default, \'O\'\'Brien, $9\') RETURNING "n, (" AS "result";',
        ["id"],
      ),
      guard,
    );
    expect(query.sql).toBe(
      'INSERT INTO "app"."logs)(, "" WHERE" ("msg)", "id", "x") SELECT \'DEFAULT\', $1, \'O\'\'Brien, $9\' WHERE (' +
        guard +
        ') AND EXISTS (SELECT (NULL::"app"."logs)(, "" WHERE")."n, (") RETURNING "n, (" AS "result"',
    );
  });

  it("filters a single typed VALUES stream, omitting only columns defaulted by all rows", () => {
    const params = ["id1", 3, "id2", 4];
    const query = guardPgDirectWrite(
      step(
        'insert into app.Items ("Id", created, qty) values ($1, DEFAULT, $2), ($3, default, $4) returning "Id"',
        params,
      ),
      guard,
    );
    expect(query.params).toBe(params);
    expect(query.sql).toBe(
      'INSERT INTO "app"."items" ("Id", "qty") SELECT "_st_values".column2, "_st_values".column3 ' +
        'FROM (VALUES (FALSE, (NULL::"app"."items")."Id", (NULL::"app"."items")."qty"), (TRUE, $1, $2), (TRUE, $3, $4)) ' +
        'AS "_st_values" WHERE "_st_values".column1 AND (' +
        guard +
        ') AND EXISTS (SELECT (NULL::"app"."items")."created") returning "Id"',
    );
  });

  it("quotes complex table and column names in type markers emitted for pgBulkInsert", () => {
    const bulk = pgBulkInsert({
      schema: "org.tenant",
      table: 'order"history',
      columns: ["id()", 'x") (y'],
      rows: [
        ["uuid1", 1],
        ["uuid2", 2],
      ],
      returning: ["id()"],
    });
    const query = guardPgDirectWrite(step(bulk.text, bulk.values), guard);
    expect(query.sql).toContain('(NULL::"org.tenant"."order""history")."x"") (y"');
    expect(query.sql).toContain("(TRUE, $1, $2), (TRUE, $3, $4)");
    expect(query.sql).toContain(
      'WHERE "_st_values".column1 AND (' + guard + ') RETURNING "id()"',
    );
  });

  it.each([
    ["(default)", "(1)"],
    ["(default), (default)", "(1), (1)"],
  ])("gates one default row per admitted input in %s", (source, rows) => {
    const query = guardPgDirectWrite(
      step("INSERT INTO jobs (flag) VALUES " + source),
      guard,
    );
    expect(query.sql).toBe(
      'INSERT INTO "jobs" SELECT FROM (VALUES ' +
        rows +
        ') AS "_st_values" WHERE (' +
        guard +
        ') AND EXISTS (SELECT (NULL::"jobs")."flag")',
    );
  });

  it("retains omitted names for PostgreSQL and reports raw column names once per insert", () => {
    const observed: { table: string; columns: readonly string[] }[] = [];
    const [first, second] = guardPgDirectWrites(
      [
        step(
          'INSERT INTO App."order""s" (qty, Typo, "x"";$9") VALUES ($1, DEFAULT, DEFAULT)',
          [42],
        ),
        step("INSERT INTO signals (missing) VALUES (DEFAULT), (DEFAULT)"),
        step("INSERT INTO logs (label) VALUES ('DEFAULT')"),
        step("UPDATE jobs SET flag=DEFAULT WHERE id=2"),
      ],
      guard,
      (table, columns) => {
        observed.push({ table, columns });
      },
    );
    expect(observed).toEqual([
      { table: '"app"."order""s"', columns: ["typo", 'x";$9'] },
      { table: '"signals"', columns: ["missing"] },
    ]);
    expect(first?.sql).toContain(
      'EXISTS (SELECT (NULL::"app"."order""s")."typo", (NULL::"app"."order""s")."x"";$9")',
    );
    expect(second?.sql).toContain('EXISTS (SELECT (NULL::"signals")."missing")');
  });

  it("keeps all untyped inputs anchored to their target column", () => {
    const query = guardPgDirectWrite(
      step("INSERT INTO jobs (n) VALUES ($1), ('12'), (NuLl)", ["3"]),
      guard,
    );
    expect(query.sql).toContain(
      '(FALSE, (NULL::"jobs")."n"), (TRUE, $1), (TRUE, \'12\'), (TRUE, NuLl)',
    );
  });

  it.each([
    ["($1), (12.50)", ["3.10"]],
    ["($1), (42)", ["foo"]],
    ["(0), (-1)", []],
    ["($1), (true)", [false]],
    ["($1), ($2::uuid)", ["a", "b"]],
    ["($1 :: integer), ($2::integer)", [1, 2]],
  ] as const)(
    "rejects typed multi-row values before common-type coercion for %s",
    (source, params) => {
      expect(() =>
        guardPgDirectWrite(step("INSERT INTO jobs (n) VALUES " + source, params), guard),
      ).toThrow(/typed expressions in guarded multi-row INSERT/u);
    },
  );

  it("allows single-row casts and typed literals because no common type is chosen", () => {
    const query = guardPgDirectWrite(
      step("INSERT INTO jobs (id, n, ready) VALUES ($1::uuid, 12.50, true)", ["id"]),
      guard,
    );
    expect(query.sql).toContain("SELECT $1::uuid, 12.50, true WHERE ");
  });

  it.each([
    "INSERT INTO jobs (n) VALUES (DEFAULT),(2)",
    "INSERT INTO jobs (n) VALUES (NULL),(DEFAULT)",
    "INSERT INTO jobs (n, ready) VALUES (1,TRUE),(2,TRUE),(3,DEFAULT)",
  ])("rejects mixed DEFAULT values in a column in %s", (sql) => {
    expect(() => guardPgDirectWrite(step(sql), guard)).toThrow(/mixing DEFAULT/u);
  });

  it.each([
    "UPDATE jobs SET n=0",
    "DELETE FROM jobs",
    "DELETE FROM jobs WHERE n=0 OR id=1",
    "DELETE FROM jobs WHERE n=0; DELETE FROM jobs WHERE n=1",
    "UPDATE jobs SET n=0 FROM another WHERE n=1",
    "UPDATE jobs SET n=0 WHERE id=2 /* trace */",
    "DELETE FROM jobs WHERE id IN (SELECT id FROM a)",
    "WITH v AS (SELECT 1) DELETE FROM jobs WHERE id=1",
    "MERGE INTO stock USING changes ON false WHEN NOT MATCHED THEN DO NOTHING",
    "CALL refresh_orders()",
    "INSERT INTO jobs VALUES (1)",
    "INSERT INTO jobs (n) SELECT n FROM stock",
    "INSERT INTO jobs (n) VALUES ((SELECT n FROM stock))",
    "INSERT INTO jobs (n) VALUES (random())",
    "INSERT INTO jobs (n) VALUES (1) ON CONFLICT DO NOTHING",
    "INSERT INTO jobs (id, n) VALUES (1, 2), (3)",
    "INSERT INTO jobs (n) VALUES ($1)",
    "INSERT INTO jobs (n) VALUES (1) RETURNING nextval('x')",
    "UPDATE _ST_GUARD_SUMMARY SET n=2 WHERE id=1",
    'DELETE FROM app."_st_guard_summary" WHERE n=2',
    'UPDATE jobs AS "_st_guard_summary" SET n=1 WHERE id=1',
    'INSERT INTO "_st_values" (n) VALUES (1),(2)',
  ])("rejects unsupported direct SQL even for one step in %s", (sql) => {
    expect(() => guardPgDirectWrite(step(sql), guard)).toThrow(
      UnsupportedCapabilityError,
    );
  });

  it("checks each direct step's declared command, placeholders and guard", () => {
    const direct = step("DELETE FROM jobs WHERE n=$1", [2]);
    expect(() => guardPgDirectWrite({ ...direct, kind: "insert" }, guard)).toThrow(
      UnsupportedCapabilityError,
    );
    expect(() => guardPgDirectWrite({ ...direct, hasReturning: true }, guard)).toThrow(
      UnsupportedCapabilityError,
    );
    expect(() =>
      guardPgDirectWrite(
        step("DELETE FROM jobs WHERE n=$1", new Array<number>(1)),
        guard,
      ),
    ).toThrow(/dense/u);
    expect(() => guardPgDirectWrite(direct, "   ")).toThrow(/empty direct write guard/u);
  });
});
