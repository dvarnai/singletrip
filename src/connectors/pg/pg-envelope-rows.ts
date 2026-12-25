import pg from "pg";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import {
  decodePgFields,
  parsePgReadRecords,
  parsePgTextRows,
  pgTextTypes,
} from "./pg-text-rows.ts";
import type { PgQueryConfig } from "./types/pg-query-config.ts";

const RAW_TEXT_TYPE_IDS = new Set<number>([
  pg.types.builtins.TEXT,
  pg.types.builtins.TIMESTAMPTZ,
  pg.types.builtins.TIMESTAMP,
  pg.types.builtins.DATE,
  pg.types.builtins.INTERVAL,
  1231,
  1115,
  1185,
  1187,
  1182,
]);

export function arrayModeTextTypeParser(
  typeId: number,
  format?: "text" | "binary",
): (value: string) => unknown {
  if (RAW_TEXT_TYPE_IDS.has(typeId)) {
    return (value: string) => value;
  }
  const lookupParser = pg.types.getTypeParser as unknown as (
    id: number,
    fmt: "text" | "binary",
  ) => (value: string) => unknown;
  return lookupParser(typeId, format ?? "text");
}

export function parseJsonRowsPayload(
  rawCell: unknown,
  item: {
    readonly driverOptions?: Readonly<Record<string, unknown>>;
    readonly resultMode?: "array" | "object";
  },
): readonly unknown[] {
  if (item.driverOptions?.types === pgTextTypes) {
    return parsePgTextRows(rawCell, item.resultMode ?? "object");
  }
  const parsed: unknown =
    typeof rawCell === "string" ? (JSON.parse(rawCell) as unknown) : rawCell;
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed as readonly unknown[];
}

/** Use the same raw OID/text transport for low-level reads as the proxy.
 * Keep type conversion after PK demultiplexing so a custom parser cannot
 * change the position used to route a row. Explicit JSON casts stay intact. */
export function guardedReadItem(
  item: ReadBatchItem<readonly unknown[]>,
): ReadBatchItem<readonly unknown[]> {
  const options = item.driverOptions;
  if (
    options?.types === pgTextTypes ||
    item.columnCastModes?.length ||
    options?.singletripForceJsonEnvelope
  ) {
    return item;
  }
  const override = options?.types as PgQueryConfig["types"];
  const types =
    override ??
    (item.resultMode === "array"
      ? { getTypeParser: arrayModeTextTypeParser }
      : undefined);
  return {
    ...item,
    driverOptions: { ...options, types: pgTextTypes },
    decodeRows: (rows) => item.decodeRows(decodePgFields(rows, types)),
  };
}

export function decodeReadEnvelope(
  items: readonly ReadBatchItem[],
  row: readonly unknown[],
  offset = 0,
) {
  return items.map((item, index) => {
    const cell = row[offset + index];
    if (offset > 0 && (cell === null || cell === undefined)) {
      throw new Error("Missing guarded PostgreSQL read result.");
    }
    const decodedRows =
      item.driverOptions?.types === pgTextTypes && typeof cell === "string"
        ? parsePgReadRecords(cell, item.resultMode ?? "object")
        : parseJsonRowsPayload(cell, item);
    return item.decodeRows(decodedRows);
  });
}
