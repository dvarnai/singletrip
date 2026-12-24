import { pgBulkInsert } from "singletrip/pg";
import type { PgBulkInsertOptions, PgQueryConfig } from "singletrip/pg";
import { describe, expect, expectTypeOf, it } from "vitest";

const row = { table: "events", columns: ["n"], rows: [[1]] } as const;

describe("pgBulkInsert configuration", () => {
  it("binds positional scalars and quotes each identifier independently", () => {
    const config = pgBulkInsert({
      schema: "org.data",
      table: 'order"history',
      columns: ["notes", "order", "counter"],
      rows: [
        ["O'Brien", true, 1n],
        [null, false, 2],
      ],
      returning: ['user"id', "notes"],
    } as const);
    expectTypeOf(config).toEqualTypeOf<PgQueryConfig>();
    expectTypeOf(pgBulkInsert).parameter(0).toEqualTypeOf<PgBulkInsertOptions>();
    expectTypeOf<PgBulkInsertOptions["rows"][number][number]>().toEqualTypeOf<
      string | number | boolean | bigint | null
    >();
    expect(config).toEqual({
      text: 'INSERT INTO "org.data"."order""history" ("notes", "order", "counter") VALUES ($1, $2, $3), ($4, $5, $6) RETURNING "user""id", "notes"',
      values: ["O'Brien", true, 1n, null, false, 2],
    });
    expect(pgBulkInsert(row).text).toBe('INSERT INTO "events" ("n") VALUES ($1)');
  });

  it.each([
    { columns: [] },
    { columns: ["n", "n"], rows: [[1, 2]] },
    { columns: [""] },
    { table: "\0" },
    { schema: "á".repeat(32) },
    { returning: [] },
    { returning: ["n", "n"] },
    { rows: [] },
    { rows: [[1, 2]] },
    { rows: [[Number.NaN]] },
    { rows: [[Number.POSITIVE_INFINITY]] },
    { rows: [new Array<number>(1)] },
    { rows: Array.from({ length: 1001 }, () => [0]) },
  ])("rejects invalid bulk input %#", (override) => {
    expect(() => pgBulkInsert({ ...row, ...override })).toThrow();
  });

  it("does not execute getters in options or nested arrays", () => {
    let entered = false;
    const access = {
      get() {
        entered = true;
        return 42;
      },
    };
    const cells = [1];
    Object.defineProperty(cells, 0, access);
    expect(() => pgBulkInsert({ ...row, rows: [cells] })).toThrow(/accessors/u);
    expect(() =>
      pgBulkInsert(Object.defineProperty({ ...row }, "schema", access)),
    ).toThrow(/accessors/u);
    expect(entered).toBe(false);
  });

  it("accepts exactly 65,000 values and never splits oversized batches", () => {
    const columns = Array.from({ length: 65 }, (_, i) => "c" + String(i));
    const rows = Array.from({ length: 1000 }, () => columns);
    const config = pgBulkInsert({ table: "events", columns, rows });
    expect(config.values).toHaveLength(65_000);
    expect(config.text.endsWith("$65000)")).toBe(true);
    columns.push("too_many");
    expect(() => pgBulkInsert({ table: "events", columns, rows })).toThrow(/65000/u);
  });
});
