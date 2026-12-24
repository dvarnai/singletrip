import { createCteSymbolicResult, UnfusableBarrierError } from "singletrip";
import { compilePgFusePlan } from "singletrip/pg";
import { describe, expect, it } from "vitest";

const rows = createCteSymbolicResult("items") as readonly { id: number }[];
const row = rows[0];
const ids = rows.map((item) => item.id);

function compile(value: unknown) {
  return compilePgFusePlan({
    steps: [
      {
        id: "items",
        kind: "read",
        label: "items",
        payload: { sql: "SELECT 12 AS id", params: [] },
        resultMode: "object",
        hasReturning: true,
        decodeRows: (data) => data,
      },
      {
        id: "consumers",
        kind: "read",
        label: "consumers",
        payload: { sql: "SELECT 1 WHERE 12 IN ($1)", params: [value] },
        resultMode: "object",
        hasReturning: true,
        decodeRows: (data) => data,
      },
    ],
    sequence: [
      { type: "step", id: "items" },
      { type: "step", id: "consumers" },
    ],
    guards: [],
  });
}

describe("Symbolic values bound as query parameters", () => {
  it.each([
    { name: "whole row", value: row },
    { name: "whole row list", value: rows },
    { name: "object with a field", value: { id: row?.id } },
    { name: "nested array", value: [{ id: row?.id }] },
    { name: "array of scalar fields", value: [row?.id] },
    { name: "nested projection", value: { ids } },
    { name: "mixed array", value: [ids[0], 4] },
  ])("rejects a $name before driver serialization", ({ value }) => {
    expect(() => compile(value)).toThrow(UnfusableBarrierError);
  });

  it("binds a direct field and a direct column projection in SQL", () => {
    const scalar = compile(row?.id);
    expect(scalar.sql).toContain('SELECT "items"."id" FROM "items" LIMIT 1');
    expect(scalar.params).toEqual([]);
    const projection = compile(ids);
    expect(projection.sql).toContain('IN (SELECT "items"."id" FROM "items")');
    expect(projection.params).toEqual([]);
  });

  it("leaves ordinary nested data intact without invoking accessors", () => {
    const input = {
      id: [7, 42],
      get label(): never {
        throw new Error("Unexpected getter");
      },
    };
    const array = Object.defineProperty([], 0, {
      get(): never {
        throw new Error("Unexpected index access");
      },
    });
    expect(compile(input).params[0]).toBe(input);
    expect(compile(array).params[0]).toBe(array);
  });

  it("finds captured fields in cyclic and deeply nested inputs", () => {
    const input: Record<string, unknown> = { row };
    input.loop = input;
    let nested: unknown = input;
    for (let i = 0; i < 15_000; i++) {
      nested = { outer: nested };
    }
    expect(() => compile(nested)).toThrow(UnfusableBarrierError);
  });
});
