import {
  Column,
  SQL,
  Subquery,
  Table,
  getTableColumns,
  getTableName,
  is,
} from "drizzle-orm";
import type { SelectedFieldsOrdered } from "drizzle-orm/pg-core";

const TEXT_CAST_COLUMN_TYPES = new Set<string>([
  "PgTimestamp",
  "PgTimestampString",
  "PgDate",
  "PgDateString",
  "PgTime",
  "PgInterval",
  "PgBigInt64",
  "PgBigSerial64",
  "PgNumeric",
  "PgNumericNumber",
  "PgNumericBigInt",
]);

function extractFieldDecoder(field: SelectedFieldsOrdered[number]["field"]): {
  readonly mapFromDriverValue: (value: unknown) => unknown;
  readonly columnType?: string;
} {
  if (is(field, Column)) {
    return field;
  }
  if (is(field, SQL)) {
    const sqlWithDecoder = field as unknown as {
      readonly decoder: { readonly mapFromDriverValue: (value: unknown) => unknown };
    };
    return sqlWithDecoder.decoder;
  }
  if (is(field, Subquery)) {
    const subqueryWithSql = field as unknown as {
      readonly _: {
        readonly sql: {
          readonly decoder: { readonly mapFromDriverValue: (value: unknown) => unknown };
        };
      };
    };
    return subqueryWithSql._.sql.decoder;
  }
  const aliasedWithSql = field as unknown as {
    readonly sql: {
      readonly decoder: { readonly mapFromDriverValue: (value: unknown) => unknown };
    };
  };
  return aliasedWithSql.sql.decoder;
}

export function computeColumnCastModes(
  fields: SelectedFieldsOrdered,
): readonly ("json" | "text")[] {
  return fields.map(({ field }) => {
    const decoder = extractFieldDecoder(field);
    if (
      "columnType" in decoder &&
      typeof decoder.columnType === "string" &&
      TEXT_CAST_COLUMN_TYPES.has(decoder.columnType)
    ) {
      return "text";
    }
    return "json";
  });
}

export function orderSelectionFields(
  fields: Record<string, unknown>,
  pathPrefix?: readonly string[],
): SelectedFieldsOrdered {
  const ordered: SelectedFieldsOrdered = [];
  for (const [name, field] of Object.entries(fields)) {
    const nextPath = pathPrefix ? [...pathPrefix, name] : [name];
    if (
      is(field, Column) ||
      is(field, SQL) ||
      is(field, SQL.Aliased) ||
      is(field, Subquery)
    ) {
      ordered.push({
        path: nextPath,
        field: field as SelectedFieldsOrdered[number]["field"],
      });
    } else if (is(field, Table)) {
      ordered.push(
        ...orderSelectionFields(
          getTableColumns(field) as Record<string, unknown>,
          nextPath,
        ),
      );
    } else if (typeof field === "object" && field !== null) {
      ordered.push(...orderSelectionFields(field as Record<string, unknown>, nextPath));
    }
  }
  return ordered;
}

export function decodeSelectedRow(
  columns: SelectedFieldsOrdered,
  row: readonly unknown[],
  joinsNotNullableMap?: Readonly<Record<string, boolean>>,
): Record<string, unknown> {
  const nullifyMap: Record<string, string | false> = {};
  const root: Record<string, unknown> = {};

  for (const [columnIndex, entry] of columns.entries()) {
    const decoder = extractFieldDecoder(entry.field);
    let current = root;
    for (const [depth, segment] of entry.path.entries()) {
      if (depth < entry.path.length - 1) {
        const existing = current[segment];
        if (typeof existing !== "object" || existing === null) {
          const nested: Record<string, unknown> = {};
          current[segment] = nested;
          current = nested;
        } else {
          current = existing as Record<string, unknown>;
        }
      } else {
        const rawValue = row[columnIndex] ?? null;
        const mapped = rawValue === null ? null : decoder.mapFromDriverValue(rawValue);
        current[segment] = mapped;
        updateJoinNullability(nullifyMap, entry, mapped, joinsNotNullableMap);
      }
    }
  }

  applyJoinNullification(root, nullifyMap, joinsNotNullableMap);
  return root;
}

function updateJoinNullability(
  nullifyMap: Record<string, string | false>,
  entry: SelectedFieldsOrdered[number],
  mappedValue: unknown,
  joinsNotNullableMap?: Readonly<Record<string, boolean>>,
): void {
  if (!joinsNotNullableMap || !is(entry.field, Column) || entry.path.length !== 2) {
    return;
  }
  const objectName = entry.path[0];
  if (!objectName) {
    return;
  }
  const tableName = getTableName(entry.field.table);
  if (!(objectName in nullifyMap)) {
    nullifyMap[objectName] = mappedValue === null ? tableName : false;
  } else if (
    typeof nullifyMap[objectName] === "string" &&
    nullifyMap[objectName] !== tableName
  ) {
    nullifyMap[objectName] = false;
  }
}

function applyJoinNullification(
  root: Record<string, unknown>,
  nullifyMap: Readonly<Record<string, string | false>>,
  joinsNotNullableMap?: Readonly<Record<string, boolean>>,
): void {
  if (!joinsNotNullableMap) {
    return;
  }
  for (const [objectName, tableName] of Object.entries(nullifyMap)) {
    if (typeof tableName === "string" && !joinsNotNullableMap[tableName]) {
      root[objectName] = null;
    }
  }
}
