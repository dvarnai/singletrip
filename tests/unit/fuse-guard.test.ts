import { describe, expect, it } from "vitest";
import { createCteColumnToken, createCteRowRef, fuseGuard } from "../../src/index.ts";
import { compileGuardAstExpr } from "../../src/connectors/pg/pg-fuse-guard-compiler.ts";
import type { FuseGuardAst } from "../../src/index.ts";

function compile(guard: FuseGuardAst) {
  const params: unknown[] = [];
  const sql = compileGuardAstExpr(guard, new Map(), undefined, params);
  return { sql, params };
}

describe("fuseGuard constants and symbolic predicates", () => {
  it("evaluates every comparison on smaller, equal and larger constants", () => {
    const cases = [
      ["=", [false, true, false]],
      ["<>", [true, false, true]],
      ["<", [true, false, false]],
      ["<=", [true, true, false]],
      [">", [false, false, true]],
      [">=", [false, true, true]],
    ] as const;
    for (const [operator, expected] of cases) {
      const actual = [1, 2, 3].map((n) => fuseGuard.compare(n, operator, 2));
      expect(actual, operator).toEqual(
        expected.map((value) => ({ kind: "constant", value })),
      );
    }
    expect(compile(fuseGuard.compare("2", "=", 2)).sql).toBe("false");
    expect(compile(fuseGuard.compare("2", "<>", 2)).sql).toBe("true");
  });

  it("distinguishes falsey values from missing values", () => {
    for (const value of [false, 0, "", null, undefined, true]) {
      const missing = value === null || value === undefined;
      const truth = { kind: "constant", value: Boolean(value) };
      const inverse = { kind: "constant", value: !value };
      expect(fuseGuard.exists(value)).toEqual(truth);
      expect(fuseGuard.notExists(value)).toEqual(inverse);
      expect(fuseGuard.isTrue(value)).toEqual(truth);
      expect(fuseGuard.isNotTrue(value)).toEqual(inverse);
      expect(fuseGuard.isNull(value)).toEqual({ kind: "constant", value: missing });
      expect(fuseGuard.isNotNull(value)).toEqual({ kind: "constant", value: !missing });
    }
  });

  it("maps nullish checks on either side to row existence or column nullability", () => {
    const row = createCteRowRef("member");
    const field = createCteColumnToken("member", ["expires"]);
    for (const missing of [null, undefined]) {
      for (const target of [row, field]) {
        const nullSql =
          target === row
            ? 'NOT EXISTS(SELECT 1 FROM "member")'
            : 'EXISTS(SELECT 1 FROM (SELECT * FROM "member" LIMIT 1) AS "member" WHERE "member"."expires" IS NULL)';
        const nonNullSql =
          target === row
            ? 'EXISTS(SELECT 1 FROM "member")'
            : 'EXISTS(SELECT 1 FROM (SELECT * FROM "member" LIMIT 1) AS "member" WHERE "member"."expires" IS NOT NULL)';
        for (const [left, right] of [
          [target, missing],
          [missing, target],
        ]) {
          expect(compile(fuseGuard.compare(left, "=", right))).toEqual({
            sql: nullSql,
            params: [],
          });
          expect(compile(fuseGuard.compare(left, "<>", right))).toEqual({
            sql: nonNullSql,
            params: [],
          });
        }
        expect(compile(fuseGuard.notExists(target)).sql).toBe(nullSql);
        expect(compile(fuseGuard.exists(target)).sql).toBe(nonNullSql);
      }
    }
    expect(fuseGuard.isTrue(row)).toEqual(fuseGuard.exists(row));
    expect(fuseGuard.isNotTrue(row)).toEqual(fuseGuard.notExists(row));
  });

  it("preserves comparison direction and bound values in a composite expression", () => {
    const active = createCteColumnToken("member", ["active"]);
    const credits = createCteColumnToken("member", ["credits"]);
    const amount = createCteColumnToken("deal", ["amount"]);
    const guard = fuseGuard.and([
      fuseGuard.or([
        fuseGuard.isTrue(active),
        fuseGuard.not(fuseGuard.isNotTrue(active)),
      ]),
      fuseGuard.compare(credits, ">=", amount),
      fuseGuard.compare(0, "<", amount),
      fuseGuard.compare(credits, "<=", 100),
    ]);
    const result = compile(guard);
    expect(result.params).toEqual([0, 100]);
    expect(result.sql).toContain('"member"."active" IS TRUE) OR (NOT (');
    expect(result.sql).toContain('"member"."active" IS NOT TRUE');
    expect(result.sql).toContain(
      '(SELECT "member"."credits" FROM "member" LIMIT 1) >= (SELECT "deal"."amount" FROM "deal" LIMIT 1)',
    );
    expect(result.sql).toContain('$1 < (SELECT "deal"."amount"');
    expect(result.sql).toContain(
      'AND EXISTS(SELECT 1 FROM (SELECT * FROM "member" LIMIT 1) AS "member" WHERE "member"."credits" <= $2)',
    );
  });

  it("uses boolean identities for empty groups and membership lists", () => {
    const role = createCteColumnToken("member", ["role"]);
    const allowed = fuseGuard.inList(role, ["admin", "owner"]);
    expect(compile(fuseGuard.and([])).sql).toBe("true");
    expect(compile(fuseGuard.or([])).sql).toBe("false");
    expect(fuseGuard.and([allowed])).toBe(allowed);
    expect(fuseGuard.or([allowed])).toBe(allowed);
    expect(compile(fuseGuard.inList(role, []))).toEqual({ sql: "false", params: [] });
    expect(compile(fuseGuard.inList(role, [], true))).toEqual({
      sql: "true",
      params: [],
    });
    expect(compile(fuseGuard.inList("owner", ["owner"])).sql).toBe("true");
    expect(compile(fuseGuard.inList("owner", ["owner"], true)).sql).toBe("false");
    expect(compile(allowed)).toEqual({
      sql: 'EXISTS(SELECT 1 FROM (SELECT * FROM "member" LIMIT 1) AS "member" WHERE "member"."role" = ANY($1))',
      params: [["admin", "owner"]],
    });
  });
});
