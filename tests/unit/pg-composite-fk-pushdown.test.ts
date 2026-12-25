import { describe, expect, it } from "vitest";
import { createCteColumnToken } from "singletrip";
import type { FuseStepEntry } from "singletrip";
import { propagateCompositeKeyPredicates } from "singletrip/pg";

const fk = {
  columns: ["org_id", "order_id", "line_no"],
  referencedTable: "orders",
  referencedColumns: ["org", "id", "line"],
};
const metadata = {
  orders: { tableName: "orders", primaryKey: ["id", "line"] },
  events: {
    tableName: "events",
    primaryKey: ["org_id", "order_id", "line_no", "id"],
    compositeForeignKeys: [fk],
  },
};

function read(id: string, sql: string, params: readonly unknown[]): FuseStepEntry {
  return {
    id,
    kind: "read",
    label: id,
    payload: { sql, params },
    resultMode: "object",
    hasReturning: true,
    decodeRows: (rows) => rows,
  };
}

const parent = {
  ...read("parent", "SELECT id AS order_key, line FROM orders WHERE org=$1", ["east"]),
  fieldToColumnMap: { orderKey: "order_key" },
};
const key = createCteColumnToken("parent", ["orderKey"], "scalar");
const line = createCteColumnToken("parent", ["line"], "scalar");
const select = "SELECT e.id FROM events AS e WHERE e.order_id=$1";
const child = read("child", select + " AND e.line_no=$2;", [key, line]);

describe("Composite FK read proofs", () => {
  it("uses a complete independent multi-column key through aliases, preserving the terminator", () => {
    const steps = propagateCompositeKeyPredicates(
      [parent, child],
      metadata,
      undefined,
      true,
    );
    expect(steps[0]).toBe(parent);
    expect(steps[1]?.payload).toEqual({
      sql: select + ' AND e.line_no=$2 AND "e"."org_id" = $3;',
      params: [key, line, "east"],
    });
    expect(child.payload.params).toHaveLength(2);
  });

  it("resolves the same projected names as the compiler and inserts before a bound LIMIT", () => {
    const source = read(
      "parent",
      "SELECT id AS order_key, line FROM orders WHERE org=$1",
      ["east"],
    );
    const target = read("child", select + " AND e.line_no=$2 LIMIT $3; ", [key, line, 1]);
    const steps = propagateCompositeKeyPredicates(
      [source, target],
      metadata,
      (name) => (name === "orderKey" ? "order_key" : name),
      true,
    );
    expect(steps[1]?.payload).toEqual({
      sql: select + ' AND e.line_no=$2 AND "e"."org_id" = $4 LIMIT $3; ',
      params: [key, line, 1, "east"],
    });
  });

  it.each([
    ["partial key", read("child", select, [key])],
    ["literal component", read("child", child.payload.sql, [key, 1])],
    [
      "different source",
      read("child", child.payload.sql, [
        key,
        createCteColumnToken("other", ["line"], "scalar"),
      ]),
    ],
    ["reversed columns", read("child", child.payload.sql, [line, key])],
    [
      "nested property",
      read("child", child.payload.sql, [
        key,
        createCteColumnToken("parent", ["line", "x"], "scalar"),
      ]),
    ],
    [
      "set token",
      read("child", child.payload.sql, [
        key,
        createCteColumnToken("parent", ["line"], "set"),
      ]),
    ],
    [
      "ambiguous binding",
      read("child", select + " AND e.line_no=$2 AND e.order_id=$1", [key, line]),
    ],
    ["expression", read("child", select + " AND e.line_no=abs($2)", [key, line])],
    ["alias mismatch", read("child", select + " AND p.line_no=$2", [key, line])],
    ["disjunction", read("child", select + " OR e.line_no=$2", [key, line])],
    ["set predicate", read("child", select + " AND e.line_no IN ($2)", [key, line])],
  ] as const)("leaves a child unchanged for a %s", (_, candidate) => {
    const steps = propagateCompositeKeyPredicates(
      [parent, { ...parent, id: "other" }, candidate],
      metadata,
      undefined,
      true,
    );
    expect(steps[2]).toBe(candidate);
  });

  it.each([
    "SELECT line AS order_key, id AS line FROM orders WHERE org=$1",
    "SELECT id AS order_key, line + 1 AS line FROM orders WHERE org=$1",
    "SELECT id AS order_key, line FROM orders WHERE org=$1 AND org=$1",
  ])("does not infer an equality from %s", (sql) => {
    const source = { ...parent, payload: { sql, params: ["east"] } };
    const steps = propagateCompositeKeyPredicates(
      [source, child],
      metadata,
      undefined,
      true,
    );
    expect(steps[1]).toBe(child);
  });

  it("never duplicates arbitrary driver conversions", () => {
    const value = { toPostgres: () => "east" };
    const source = { ...parent, payload: { ...parent.payload, params: [value] } };
    const steps = propagateCompositeKeyPredicates(
      [source, child],
      metadata,
      undefined,
      true,
    );
    expect(steps[1]).toBe(child);
  });
});
