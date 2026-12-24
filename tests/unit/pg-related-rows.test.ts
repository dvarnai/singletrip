import { describe, expect, it } from "vitest";
import { classifyPgStatement, pgAncestors, pgRelatedRows } from "singletrip/pg";
import type { PgRelatedRowsOptions } from "singletrip/pg";

const parent = { schema: 'My "App"', table: "Order", key: "id", columns: ["id", 'a"b'] };
const child = { table: "Item", key: "item id", parentKey: "owner", columns: ["amount"] };
const related = {
  parent,
  child,
  parentKeys: ["o'brien"],
  limitPerParent: 2,
} satisfies PgRelatedRowsOptions;
const chain = { ...parent, parentKey: "up", start: "x'y", maxDepth: 12, maxRows: 4 };

describe("Set-based PostgreSQL read helpers", () => {
  it("quotes schema, table and output names individually and binds the values", () => {
    const config = pgRelatedRows(related);
    expect(classifyPgStatement(config.text)).toBe("read");
    expect(config.text).toContain('FROM "My ""App"""."Order" AS p');
    expect(config.text).toContain('p."a""b" AS "parent_a""b"');
    expect(config.text).toContain('c."amount" AS "child_amount"');
    expect(config.text).toContain('WHERE c."owner" = p."id"');
    expect(config.text).toContain('WHERE p."id" = ANY($1)');
    expect(config.text).toContain('ORDER BY p."id" ASC, c."item id" ASC');
    expect(config.text).not.toContain("o'brien");
    expect(config.values).toEqual([["o'brien"], 2]);
  });

  it("retains a supplied key order and binds an equality filter", () => {
    const config = pgRelatedRows({
      parent: { ...parent, orderBy: [{ column: "id", direction: "desc" }] },
      child: { ...child, orderBy: [{ column: "score", direction: "desc" }] },
      limitPerParent: 5,
      where: { column: 'a"b', value: "abc" },
    });
    expect(config.text).toContain('WHERE p."a""b" = $1');
    expect(config.text).toContain('ORDER BY c."score" DESC, c."item id" ASC');
    expect(config.text).toContain(
      'ORDER BY p."id" DESC, c."score" DESC, c."item id" ASC',
    );
    expect(config.values).toEqual(["abc", 5]);
  });

  it("limits the recursive work itself and guards cycles on the native key", () => {
    const config = pgAncestors(chain);
    expect(classifyPgStatement(config.text)).toBe("read");
    expect(config.values).toEqual(["x'y", 3, 4]);
    expect(config.text).not.toContain("x'y");
    expect(config.text).toContain('WHERE n."id" = $1');
    expect(config.text).toContain('w.depth < $2 AND NOT (n."id" = ANY(w.path))');
    expect(config.text).toContain("ORDER BY depth ASC");
    expect(config.text).toContain("LIMIT $3");
    expect(pgAncestors({ ...chain, table: "_st_chain" }).text).toContain(
      "WITH RECURSIVE _st_chain_1 ",
    );
  });

  it.each([
    { parent: { ...parent, columns: [] } },
    { parent: { ...parent, columns: ["id", "id"] } },
    { parent: { ...parent, columns: ["é".repeat(29)] } },
    { parent: { ...parent, schema: "" } },
    { parent: { ...parent, table: "bad\0name" } },
    { child: { ...child, columns: [] } },
    { child: { ...child, parentKey: child.key } },
    { child: { ...child, orderBy: [{ column: "score", direction: "desc nulls last" }] } },
    { child: { ...child, orderBy: [{ column: "score" }, { column: "score" }] } },
    { where: { column: "id", value: 1 } },
    { parentKeys: undefined },
    { parentKeys: "bad" },
    { limitPerParent: 0 },
    { limitPerParent: 1001 },
    { limitPerParent: 1.5 },
  ])(
    "rejects malformed parent/child options %o",
    (overrides: Record<string, unknown>) => {
      expect(() => pgRelatedRows({ ...related, ...overrides })).toThrow();
    },
  );

  it.each([
    { maxDepth: -1 },
    { maxDepth: 1001 },
    { maxRows: 0 },
    { maxRows: 1002 },
    { maxRows: NaN },
    { start: null },
    { columns: [] },
    { parentKey: "id" },
  ])("rejects malformed recursion options %o", (overrides) => {
    expect(() => pgAncestors({ ...chain, ...overrides })).toThrow();
  });
});
