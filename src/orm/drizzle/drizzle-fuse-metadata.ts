import { Column, Table, getTableColumns, is } from "drizzle-orm";
import { isCteColumnToken } from "../../core/symbolic-cte-proxy.ts";

const PATCHED_COLUMNS = new WeakSet<Column>();

function patchColumnTokenPassthrough(column: Column): void {
  if (PATCHED_COLUMNS.has(column)) {
    return;
  }
  PATCHED_COLUMNS.add(column);
  const original = column.mapToDriverValue.bind(column);
  column.mapToDriverValue = (value: unknown): unknown => {
    if (isCteColumnToken(value)) {
      return value;
    }
    if (Array.isArray(value) && value.length === 1 && isCteColumnToken(value[0])) {
      return value;
    }
    return original(value);
  };
}

export function prepareDrizzleSchemaForFuse(
  schema: Record<string, unknown> | undefined,
): Readonly<Record<string, string>> {
  if (!schema) {
    return {};
  }
  const map: Record<string, string> = {};
  for (const entry of Object.values(schema)) {
    if (is(entry, Table)) {
      const cols = getTableColumns(entry) as Record<string, Column>;
      for (const [jsKey, col] of Object.entries(cols)) {
        patchColumnTokenPassthrough(col);
        map[jsKey] = col.name;
      }
    }
  }
  return map;
}

export function buildDrizzleQueryColumnMap(
  fieldsArg: unknown,
  schemaMap: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  if (!Array.isArray(fieldsArg)) {
    return schemaMap;
  }
  const merged: Record<string, string> = { ...schemaMap };
  for (const item of fieldsArg) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const candidate = item as {
      readonly path?: unknown;
      readonly field?: unknown;
    };
    if (Array.isArray(candidate.path) && typeof candidate.path[0] === "string") {
      const jsProp = candidate.path[0];
      if (is(candidate.field, Column)) {
        patchColumnTokenPassthrough(candidate.field);
        merged[jsProp] = candidate.field.name;
      }
    }
  }
  return merged;
}
