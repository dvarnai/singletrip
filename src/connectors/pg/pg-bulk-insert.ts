import { ident, table } from "./pg-helper-options.ts";
import type { PgBulkInsertOptions } from "./types/pg-bulk-insert-options.ts";
import type { PgQueryConfig } from "./types/pg-query-config.ts";

const MAX_ROWS = 1000;
const MAX_VALUES = 65_000;

function assertPlainOptions(options: PgBulkInsertOptions): void {
  const proto: unknown = Object.getPrototypeOf(options);
  if (proto !== null && proto !== Object.prototype) {
    throw new TypeError("Pass plain data to pgBulkInsert.");
  }
  for (const key of ["schema", "table", "columns", "rows", "returning"]) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (descriptor && !("value" in descriptor)) {
      throw new TypeError("Bulk insert options cannot contain accessors.");
    }
  }
}

function assertArray(input: unknown): void {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) {
    throw new TypeError("Use plain arrays for bulk insert columns and rows.");
  }
}

// Read data properties directly, without invoking index getters or iterators
// a second time during replay.
function element<T>(items: readonly T[], index: number): T {
  const descriptor = Object.getOwnPropertyDescriptor(items, index);
  if (!descriptor || !("value" in descriptor)) {
    throw new TypeError("Use dense bulk insert arrays without accessors.");
  }
  return descriptor.value as T;
}

function projection(columns: readonly string[]): string {
  assertArray(columns);
  if (!columns.length || columns.length > MAX_VALUES) {
    throw new RangeError("Use a nonempty list of bulk insert columns.");
  }
  const names = new Set<string>();
  for (let i = 0; i < columns.length; ++i) {
    names.add(ident(element(columns, i)));
  }
  if (names.size !== columns.length) {
    throw new TypeError("Use distinct bulk insert column names.");
  }
  return [...names].join(", ");
}

function scalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    typeof value === "bigint" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** Build a single INSERT. Values are bound in row order, including caller-supplied keys. */
export function pgBulkInsert(options: PgBulkInsertOptions): PgQueryConfig {
  assertPlainOptions(options);
  const { columns, rows, returning } = options;
  const source = table(options);
  const names = projection(columns);
  const suffix = returning === undefined ? "" : " RETURNING " + projection(returning);
  assertArray(rows);
  if (
    rows.length === 0 ||
    rows.length > MAX_ROWS ||
    rows.length * columns.length > MAX_VALUES
  ) {
    throw new RangeError("Bulk inserts require 1 to 1000 rows and at most 65000 values.");
  }

  const values: unknown[] = [];
  const tuples: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = element(rows, i);
    assertArray(row);
    if (row.length !== columns.length) {
      throw new RangeError("Each row must contain one value per bulk insert column.");
    }
    const params: string[] = [];
    for (let j = 0; j < row.length; j++) {
      const value = element(row, j);
      if (!scalar(value)) {
        throw new TypeError("Bulk insert values must be finite scalar inputs or null.");
      }
      params.push("$" + String(values.push(value)));
    }
    tuples.push("(" + params.join(", ") + ")");
  }
  return {
    text: `INSERT INTO ${source} (${names}) VALUES ${tuples.join(", ")}${suffix}`,
    values,
  };
}
