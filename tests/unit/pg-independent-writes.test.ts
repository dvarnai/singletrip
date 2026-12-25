import { describe, expect, it } from "vitest";
import { assertIndependentPgWrites } from "../../src/connectors/pg/pg-independent-writes.ts";
import { describePgStatement } from "../../src/connectors/pg/pg-sql-classifier.ts";
import { UnsupportedCapabilityError } from "../../src/core/errors/unsupported-capability-error.ts";
import type { MutationStepSpec } from "../../src/core/types/mutation-step-spec.ts";

function step(sql: string, params: readonly unknown[] = []): MutationStepSpec {
  const { command, hasReturning } = describePgStatement(sql);
  return {
    name: "test",
    kind: command === "DELETE" ? "delete" : command === "UPDATE" ? "update" : "insert",
    unguardedQuery: { sql, params },
    hasReturning,
    columnCastModes: [],
    buildGuardedQuery() {
      throw new Error("Independent validation must not call a guarded builder");
    },
    decodeRows: (rows) => rows,
  };
}

const other = step("INSERT INTO logs (id) VALUES (1)");

function validate(candidate: MutationStepSpec) {
  assertIndependentPgWrites([other, candidate]);
}

describe("Independent PostgreSQL write grammar", () => {
  it("accepts quoted columns, grouped comparisons, defaults and parameter casts", () => {
    assertIndependentPgWrites([
      step(
        'insert into "public"."events" ("id", "n", "ok") values ($1::uuid, default, true), ($2::uuid, -2.5, false) returning "id" as "eventId", "n"',
        ["a", "b"],
      ),
      step(
        'update "tenant"."counters" set "n" = "counters"."n" + $1, "tag" = default where ("tenant"."counters"."id" = $2 and ("n" >= 0 and tag is not null)) returning "tenant"."counters".*',
        [2, "c"],
      ),
      step(
        'delete from "queue" where "queue"."key" = $1 AND parent IS NULL returning "queue".*;',
        ["d"],
      ),
      step(
        "update users set age=age-1, active=null where id=$1::integer returning 1 as changed",
        [2],
      ),
    ]);
  });

  it("does not interpret punctuation, SQL or placeholders in quoted text as tokens", () => {
    validate(
      step(
        'INSERT INTO "app.data"."row""log" ("field;$99", "returning") VALUES (\'a; -- $9 /* SELECT */ O\'\'Brien\', $1) RETURNING "field;$99";\n',
        ["name"],
      ),
    );
  });

  it("accepts exact out-of-order and repeated binds, including a separate RETURNING projection", () => {
    validate(
      step(
        'update t set x=$2, y=$1::text where id!=$2 and qty<=$3 and a<>0 returning t.id, "x" as "label"',
        ["y", 1, 2],
      ),
    );
  });

  it.each([
    "WITH v AS (SELECT 1) INSERT INTO t (id) VALUES (1)",
    "CALL refresh_orders()",
    "MERGE INTO stock USING changes ON false WHEN NOT MATCHED THEN DO NOTHING",
    "SELECT 1",
    "INSERT INTO t (id) SELECT id FROM a",
    "INSERT INTO t (id) VALUES ((SELECT id FROM a))",
    "INSERT INTO t (id) VALUES (1) ON CONFLICT DO NOTHING",
    "INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id=2",
    "INSERT INTO t DEFAULT VALUES",
    "INSERT INTO t VALUES (1)",
    "INSERT INTO t (id) VALUES ()",
    "INSERT INTO t (id, x) VALUES (1, 2), (3)",
    "INSERT INTO t (id) VALUES (1, 2)",
    'INSERT INTO t (ID, "id") VALUES (1, 2)',
    "INSERT INTO t (x) VALUES (random())",
    "INSERT INTO t (x) VALUES (CURRENT_DATE)",
    "UPDATE t SET x=1",
    "DELETE FROM t RETURNING *",
    "UPDATE t SET x=1, x=2 WHERE id=2",
    "UPDATE t SET n=other.n+1 WHERE id=2",
    "UPDATE t SET n=qty+1 WHERE id=2",
    "UPDATE t SET n=n+1+2 WHERE id=2",
    "UPDATE t SET n=(SELECT n FROM other) WHERE id=2",
    "UPDATE t SET n=1 FROM other WHERE id=2",
    "UPDATE t SET n=1 WHERE id=(SELECT id FROM other)",
    "DELETE FROM t USING other WHERE id=1",
    "DELETE FROM t WHERE id=1 OR id=2",
    "DELETE FROM t WHERE TRUE",
    "DELETE FROM t WHERE id IN (SELECT id FROM other)",
    "DELETE FROM t WHERE other.id=2",
    "DELETE FROM t WHERE other.t.id=2",
    "DELETE FROM t WHERE id=-random()",
    "DELETE FROM t WHERE id=1 RETURNING other.id",
    "DELETE FROM t WHERE id=1 RETURNING id, *",
    "DELETE FROM t WHERE id=1 RETURNING *, id",
    "DELETE FROM t WHERE id=1 RETURNING id + 1",
    "DELETE FROM t WHERE id=1 RETURNING (SELECT 1)",
    "DELETE FROM t WHERE id=1 RETURNING clock_timestamp()",
    "DELETE FROM t WHERE id=1 RETURNING",
    "DELETE FROM t WHERE id=1 RETURNING _st_s0.id",
    'DELETE FROM "_st_s0" WHERE id=1',
    "DELETE FROM _ST_G1 WHERE id=1",
    "DELETE FROM t WHERE " + "(".repeat(17) + "id=1" + ")".repeat(17),
  ])("rejects unsupported syntax in %s", (sql) => {
    expect(() => {
      validate(step(sql));
    }).toThrow(/independent writes/u);
  });

  it.each([
    "current_user",
    "CURRENT_TIMESTAMP",
    "current_date",
    "current_time",
    "current_role",
    "current_schema",
    "current_catalog",
    "user",
    "Session_User",
    "system_user",
    "localtime",
    "localtimestamp",
  ])("keeps SQL value expressions out of column positions for %s", (special) => {
    expect(() => {
      validate(step("DELETE FROM t WHERE id=1 RETURNING " + special));
    }).toThrow(/independent/u);
    expect(() => {
      validate(step("DELETE FROM t WHERE " + special + "='x'"));
    }).toThrow(/independent/u);
    validate(step('DELETE FROM t WHERE id=1 RETURNING "' + special + '"'));
  });

  it.each([
    "/* trace */ INSERT INTO t (id) VALUES (1)",
    "INSERT INTO t (id) VALUES (1) -- tail",
    "INSERT INTO t (id) VALUES (1) /* nested /* */ */",
    "INSERT INTO t (id) VALUES (1) /*",
    "INSERT INTO t (id) VALUES (1); DELETE FROM t WHERE id=1",
    "INSERT INTO t (id) VALUES (1);;",
    "DELETE FROM t WHERE n=2; --\nSELECT 1",
    "DELETE FROM t WHERE n=1\0;DELETE FROM t",
    "DELETE FROM t WHERE n=1RETURNING *",
    'DELETE FROM t WHERE n=1 RETURNING "unfinished""',
    "DELETE FROM t WHERE n='unfinished''",
    "DELETE FROM t WHERE n=$$quoted$$",
    "DELETE FROM t WHERE n=E'quoted'",
    "DELETE FROM t WHERE n='back\\slash'",
    'DELETE FROM "" WHERE id=1',
    'DELETE FROM "\ud800" WHERE id=1',
  ])("consumes all tokens and rejects ambiguous input %#", (sql) => {
    expect(() => {
      validate(step(sql));
    }).toThrow(/independent/u);
  });

  it.each([
    ["$0", [1]],
    ["$01", [1]],
    ["$1", []],
    ["$2", [1, 2]],
    ["$1", [1, 2]],
    ["$1", new Array<number>(1)],
    ["$1bad", [1]],
    ["$1::custom", [1]],
    ["$1::uuid::text", [1]],
    ["$9999999999999999999", [1]],
    ["'$1'", [1]],
  ] as const)("checks arity and placeholder spelling for %s (%#)", (value, params) => {
    expect(() => {
      validate(step("INSERT INTO t (n) VALUES (" + value + ")", params));
    }).toThrow(/independent/u);
  });

  it("rejects metadata inconsistent with the SQL", () => {
    expect(() => {
      validate({ ...other, kind: "update" });
    }).toThrow(/independent/u);
    expect(() => {
      validate({ ...other, hasReturning: true });
    }).toThrow(/independent/u);
    expect(() => {
      validate({ ...step("DELETE FROM t WHERE n=1 RETURNING *"), hasReturning: false });
    }).toThrow(/independent/u);
  });

  it("enforces the PostgreSQL bind limit across statements, including the boundary", () => {
    const values = Array.from({ length: 65_534 }, (_, i) => "($" + String(i + 1) + ")");
    const big = step("INSERT INTO t (n) VALUES " + values.join(","), values);
    const small = step("INSERT INTO logs (n) VALUES ($1)", [2]);
    assertIndependentPgWrites([small, big]);
    expect(() => {
      assertIndependentPgWrites([small, small, big]);
    }).toThrow(/65535/u);
  });
});

describe("Independent PostgreSQL write targets", () => {
  const remove = (target: string) => step("DELETE FROM " + target + " WHERE id=1");
  const insert = (target: string) => step("INSERT INTO " + target + " (id) VALUES (1)");

  it("allows same-target plain inserts and distinct, explicit schemas", () => {
    assertIndependentPgWrites([
      insert("public.logs"),
      insert('"logs"'),
      insert("LOGS"),
      remove("tenant_a.jobs"),
      remove("tenant_b.jobs"),
      remove('"Jobs"'),
      remove('"tenant_a.jobs"'),
      remove('"a""b"'),
      remove('"' + "á".repeat(31) + 'b"'),
    ]);
  });

  it.each([
    ["users", "USERS"],
    ['"users"', "Users"],
    ["app.users", "users"],
    ["users", "app.users"],
    ["org.jobs", '"org"."jobs"'],
    ['"a""b"', '"a""b"'],
    ["pg_temp.t", "pg_temp_7.t"],
  ])("rejects possibly shared targets %s and %s", (a, b) => {
    for (const pair of [
      [remove(a), remove(b)],
      [insert(a), remove(b)],
      [remove(a), insert(b)],
    ]) {
      expect(() => {
        assertIndependentPgWrites(pair);
      }).toThrow(/independent.*target/u);
    }
  });

  it("keeps all previous targets in scope for later unqualified inserts", () => {
    expect(() => {
      assertIndependentPgWrites([remove("a.t"), insert("b.t"), insert("t")]);
    }).toThrow(/independent/u);
    expect(() => {
      assertIndependentPgWrites([insert("b.t"), insert("t"), remove("a.t")]);
    }).toThrow(UnsupportedCapabilityError);
  });

  it("refuses PostgreSQL identifier truncation, including multibyte names", () => {
    validate(remove("x".repeat(63)));
    expect(() => {
      validate(remove("x".repeat(64)));
    }).toThrow(/independent.*63/u);
    expect(() => {
      validate(remove('"' + "á".repeat(32) + '"'));
    }).toThrow(/independent.*63/u);
  });
});
