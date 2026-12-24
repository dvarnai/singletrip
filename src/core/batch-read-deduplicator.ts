import type { DatabaseConnector } from "./interfaces/database-connector.ts";
import { isCteColumnToken, isPoisonedCteValue } from "./symbolic-cte-proxy.ts";
import type { CanonicalReadAst } from "./types/canonical-read-ast.ts";
import type { DeduplicatedReadBatch } from "./types/deduplicated-read-batch.ts";
import type { PendingReadEntry } from "./types/pending-read-entry.ts";
import type { ReadBatchItem } from "./types/read-batch-item.ts";

const MAX_PARAM_SERIALIZE_DEPTH = 16;

function serializeObjectParam(value: object, depth: number): string | null {
  if (isCteColumnToken(value)) {
    return value.__singletripCteToken === "poisoned"
      ? null
      : `cte:${value.__singletripCteToken}:${value.stepId}.${value.propertyPath.join(".")}`;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? "d:NaN" : `d:${String(ms)}`;
  }
  if (value instanceof Uint8Array) {
    const hex = Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("");
    return `u8:${hex}`;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const elem of value) {
      const ser = serializeParamValue(elem, depth + 1);
      if (ser === null) {
        return null;
      }
      parts.push(ser);
    }
    return `[${parts.join(",")}]`;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const ser = serializeParamValue(record[key], depth + 1);
    if (ser === null) {
      return null;
    }
    pairs.push(`${JSON.stringify(key)}:${ser}`);
  }
  return `{${pairs.join(",")}}`;
}

export function serializeParamValue(value: unknown, depth = 0): string | null {
  if (depth > MAX_PARAM_SERIALIZE_DEPTH) {
    return null;
  }
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "undef";
  }
  if (typeof value === "string") {
    return isPoisonedCteValue(value) !== null ? null : `s:${JSON.stringify(value)}`;
  }
  if (typeof value === "number") {
    return Number.isNaN(value)
      ? "n:NaN"
      : Object.is(value, -0)
        ? "n:-0"
        : `n:${String(value)}`;
  }
  if (typeof value === "boolean") {
    return value ? "b:1" : "b:0";
  }
  if (typeof value === "bigint") {
    return `bi:${String(value)}`;
  }
  if (typeof value === "object") {
    return serializeObjectParam(value, depth);
  }
  return null;
}

export function buildReadFingerprint(
  normalizedSql: string | null,
  params: readonly unknown[],
  resultMode: "array" | "object" | undefined,
  castModes: readonly ("json" | "text")[] | undefined,
  hasCustomTypes = false,
): string | null {
  if (normalizedSql === null) {
    return null;
  }
  const paramParts: string[] = [];
  for (const param of params) {
    const ser = serializeParamValue(param);
    if (ser === null) {
      return null;
    }
    paramParts.push(ser);
  }
  const modeKey = resultMode ?? "object";
  const castKey = castModes ? castModes.join(",") : "";
  const typesKey = hasCustomTypes ? "customTypes" : "defaultTypes";
  return `${modeKey}|${typesKey}|${castKey}|${normalizedSql}|[${paramParts.join(",")}]`;
}

export function computeReadItemDedupKey(
  item: ReadBatchItem,
  policy: Pick<DatabaseConnector, "canonicalizeRead" | "fingerprintReadSql">,
): { readonly key: string | null; readonly ast: CanonicalReadAst | null } {
  const hasCastModes = Boolean(item.columnCastModes?.length);
  const ast = hasCastModes ? null : (policy.canonicalizeRead?.(item.payload) ?? null);
  const hasCustomTypes = Boolean(item.driverOptions?.types);
  if (ast) {
    const modeSuffix =
      ast.selectAll || ast.columns.length === 0
        ? `|mode:${item.resultMode ?? "object"}`
        : "";
    return {
      key: `${ast.semanticKey}${modeSuffix}|types:${String(hasCustomTypes)}`,
      ast,
    };
  }
  return {
    key: buildReadFingerprint(
      policy.fingerprintReadSql?.(item.payload.sql) ?? null,
      item.payload.params,
      item.resultMode,
      item.columnCastModes,
      hasCustomTypes,
    ),
    ast: null,
  };
}

export function deduplicatePendingReads(
  batch: readonly PendingReadEntry[],
  enabled: boolean,
  policy: Pick<DatabaseConnector, "canonicalizeRead" | "fingerprintReadSql">,
): DeduplicatedReadBatch {
  if (!enabled || batch.length <= 1) {
    return {
      physicalItems: batch.map((entry) => ({
        ...entry.item,
        decodeRows: (rows: readonly unknown[]) => rows,
      })),
      groups: batch.map((entry) => [entry]),
      deduplicatedCount: 0,
    };
  }

  const physicalItems: ReadBatchItem<readonly unknown[]>[] = [];
  const groups: PendingReadEntry[][] = [];
  const astsByEntry = new WeakMap<PendingReadEntry, CanonicalReadAst | null>();
  const indexByFingerprint = new Map<string, number>();
  let deduplicatedCount = 0;

  for (const entry of batch) {
    const { key: fp, ast } = computeReadItemDedupKey(entry.item, policy);
    astsByEntry.set(entry, ast);

    const existingIdx = fp !== null ? indexByFingerprint.get(fp) : undefined;
    if (
      existingIdx !== undefined &&
      physicalItems[existingIdx]?.driverOptions?.types === entry.item.driverOptions?.types
    ) {
      groups[existingIdx]?.push(entry);
      deduplicatedCount += 1;
      continue;
    }

    const newIdx = physicalItems.length;
    if (fp !== null) {
      indexByFingerprint.set(fp, newIdx);
    }
    physicalItems.push({
      ...entry.item,
      decodeRows: (rows: readonly unknown[]) => rows,
    });
    groups.push([entry]);
  }

  return {
    physicalItems,
    groups,
    deduplicatedCount,
    entryAsts: astsByEntry,
  };
}
