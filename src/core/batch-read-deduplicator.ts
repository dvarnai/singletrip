import { UnsupportedCapabilityError } from "./errors/unsupported-capability-error.ts";
import type { DatabaseConnector } from "./interfaces/database-connector.ts";
import type { RoundTripBudgetTracker } from "./round-trip-budget-tracker.ts";
import { isCteColumnToken, isPoisonedCteValue } from "./symbolic-cte-proxy.ts";
import type { BatchOptimizerOptions } from "./types/batch-optimizer-options.ts";
import type { DeduplicatedReadBatch } from "./types/deduplicated-read-batch.ts";
import type { PendingReadEntry } from "./types/pending-read-entry.ts";
import type { ReadBatchItem } from "./types/read-batch-item.ts";
import type { TableOptimizerMetadata } from "./types/table-optimizer-metadata.ts";

const MAX_PARAM_SERIALIZE_DEPTH = 16;

const VOLATILE_SQL_PATTERN =
  /\b(?:random|gen_random_uuid|uuid_generate_v[1-7]|nextval|setval|currval|lastval|clock_timestamp|timeofday|txid_current|pg_current_xact_id|pg_sleep|pg_advisory_lock|pg_advisory_xact_lock|pg_try_advisory_lock|pg_try_advisory_xact_lock|pg_advisory_unlock|pg_advisory_unlock_all|pg_notify|set_config|dblink|lo_creat|lo_unlink|lo_import|lo_export)\s*\(/iu;

function readNestedBlockCommentEnd(sqlText: string, start: number): number {
  let cur = start + 2;
  let depth = 1;
  while (cur < sqlText.length && depth > 0) {
    if (sqlText[cur] === "/" && sqlText[cur + 1] === "*") {
      depth += 1;
      cur += 2;
    } else if (sqlText[cur] === "*" && sqlText[cur + 1] === "/") {
      depth -= 1;
      cur += 2;
    } else {
      cur += 1;
    }
  }
  return cur;
}

function readEscapedLiteralEnd(sqlText: string, start: number): number {
  let cur = start + 2;
  while (cur < sqlText.length) {
    if (sqlText[cur] === "\\") {
      cur += 2;
    } else if (sqlText[cur] === "'" && sqlText[cur + 1] === "'") {
      cur += 2;
    } else if (sqlText[cur] === "'") {
      return cur + 1;
    } else {
      cur += 1;
    }
  }
  return sqlText.length;
}

function readDelimitedTokenEnd(sqlText: string, start: number, quote: "'" | '"'): number {
  let cur = start + 1;
  while (cur < sqlText.length) {
    if (sqlText[cur] === quote && sqlText[cur + 1] === quote) {
      cur += 2;
    } else if (sqlText[cur] === quote) {
      return cur + 1;
    } else {
      cur += 1;
    }
  }
  return sqlText.length;
}

function scanQuotedOrCommentToken(
  sqlText: string,
  index: number,
): { readonly end: number; readonly kind: "comment" | "string" | "ident" } | null {
  const ch = sqlText[index];
  const next = sqlText[index + 1];

  if (ch === "-" && next === "-") {
    const nl = sqlText.indexOf("\n", index + 2);
    return { end: nl === -1 ? sqlText.length : nl + 1, kind: "comment" };
  }
  if (ch === "/" && next === "*") {
    return { end: readNestedBlockCommentEnd(sqlText, index), kind: "comment" };
  }
  const prevChar = index > 0 ? (sqlText[index - 1] ?? "") : "";
  if ((ch === "E" || ch === "e") && next === "'" && !/[A-Za-z0-9_]/u.test(prevChar)) {
    return { end: readEscapedLiteralEnd(sqlText, index), kind: "string" };
  }
  if (ch === "'" || ch === '"') {
    return {
      end: readDelimitedTokenEnd(sqlText, index, ch),
      kind: ch === '"' ? "ident" : "string",
    };
  }
  if (ch === "$") {
    const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(sqlText.slice(index));
    if (tag) {
      const close = sqlText.indexOf(tag[0], index + tag[0].length);
      return {
        end: close === -1 ? sqlText.length : close + tag[0].length,
        kind: "string",
      };
    }
  }
  return null;
}

function stripLiteralsAndCommentsForVolatilityCheck(sqlText: string): string {
  const chunks: string[] = [];
  let index = 0;
  while (index < sqlText.length) {
    const token = scanQuotedOrCommentToken(sqlText, index);
    if (token) {
      chunks.push(token.kind === "ident" ? sqlText.slice(index, token.end) : " ");
      index = token.end;
      continue;
    }
    chunks.push(sqlText[index] ?? "");
    index += 1;
  }
  return chunks.join("");
}

export function hasVolatileSqlFunction(sqlText: string): boolean {
  return VOLATILE_SQL_PATTERN.test(stripLiteralsAndCommentsForVolatilityCheck(sqlText));
}

export function normalizeSqlForFingerprint(sqlText: string): string {
  const chunks: string[] = [];
  let index = 0;
  let prevWasSpace = true;

  while (index < sqlText.length) {
    const token = scanQuotedOrCommentToken(sqlText, index);
    if (token) {
      if (token.kind === "comment") {
        if (!prevWasSpace) {
          chunks.push(" ");
          prevWasSpace = true;
        }
      } else {
        chunks.push(sqlText.slice(index, token.end));
        prevWasSpace = false;
      }
      index = token.end;
      continue;
    }

    const ch = sqlText[index] ?? "";
    if (/\s/u.test(ch)) {
      if (!prevWasSpace) {
        chunks.push(" ");
        prevWasSpace = true;
      }
      index += 1;
      continue;
    }

    chunks.push(ch);
    prevWasSpace = false;
    index += 1;
  }

  return chunks
    .join("")
    .trim()
    .replace(/(?:;\s*)+$/u, "")
    .trim();
}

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

function serializeParamValue(value: unknown, depth = 0): string | null {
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

export function buildQueryFingerprint(
  sqlText: string,
  params: readonly unknown[],
  resultMode: "array" | "object" | undefined,
  castModes: readonly ("json" | "text")[] | undefined,
  hasCustomTypes = false,
): string | null {
  if (hasVolatileSqlFunction(sqlText)) {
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
  const normSql = normalizeSqlForFingerprint(sqlText);
  const modeKey = resultMode ?? "object";
  const castKey = castModes ? castModes.join(",") : "";
  const typesKey = hasCustomTypes ? "customTypes" : "defaultTypes";
  return `${modeKey}|${typesKey}|${castKey}|${normSql}|[${paramParts.join(",")}]`;
}

export function deduplicatePendingReads(
  batch: readonly PendingReadEntry[],
  enabled: boolean,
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
  const indexByFingerprint = new Map<string, number>();
  let deduplicatedCount = 0;

  for (const entry of batch) {
    const fp = buildQueryFingerprint(
      entry.item.payload.sql,
      entry.item.payload.params,
      entry.item.resultMode,
      entry.item.columnCastModes,
      Boolean(entry.item.driverOptions?.types),
    );

    const existingIdx = fp !== null ? indexByFingerprint.get(fp) : undefined;
    if (existingIdx !== undefined) {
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
  };
}

function attachOptimizerContext(
  items: readonly ReadBatchItem<readonly unknown[]>[],
  schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>>,
  optimizerOptions: BatchOptimizerOptions | undefined,
): readonly ReadBatchItem<readonly unknown[]>[] {
  const hasMeta = Object.keys(schemaMetadata).length > 0;
  if (!hasMeta && !optimizerOptions) {
    return items;
  }
  return items.map((item) => ({
    ...item,
    driverOptions: {
      ...item.driverOptions,
      ...(hasMeta ? { singletripSchemaMetadata: schemaMetadata } : {}),
      ...(optimizerOptions ? { singletripOptimizerOptions: optimizerOptions } : {}),
    },
  }));
}

function resolveDeduplicatedGroups(
  groups: readonly (readonly PendingReadEntry[])[],
  rawResults: readonly unknown[],
  budget: RoundTripBudgetTracker,
): void {
  let extraSaved = 0;
  for (const [groupIdx, group] of groups.entries()) {
    const cell = rawResults[groupIdx];
    if (typeof cell === "object" && cell !== null && "__singletripSavedCtes" in cell) {
      const wrapped = cell as {
        readonly rows: readonly unknown[];
        readonly __singletripSavedCtes: number;
      };
      extraSaved += wrapped.__singletripSavedCtes;
      for (const entry of group) {
        entry.resolve(entry.item.decodeRows(wrapped.rows));
      }
    } else {
      const rows = (cell as readonly unknown[] | undefined) ?? [];
      for (const entry of group) {
        entry.resolve(entry.item.decodeRows(rows));
      }
    }
  }
  if (extraSaved > 0) {
    budget.recordAdditionalSavings(extraSaved);
  }
}

export async function executeOptimizedReadBatchFlush(
  batch: readonly PendingReadEntry[],
  connector: DatabaseConnector,
  budget: RoundTripBudgetTracker,
  schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>>,
  optimizerOptions: BatchOptimizerOptions | undefined,
): Promise<void> {
  const dedupEnabled = optimizerOptions?.deduplicateExactReads ?? true;
  const deduped = deduplicatePendingReads(batch, dedupEnabled);
  const physicalItems = deduped.physicalItems;
  const labels = physicalItems.map((item) => item.label);
  const kind = physicalItems.length > 1 ? "read-fused" : "read-single";
  try {
    if (physicalItems.length > 1 && !connector.capabilities.supportsReadFusion) {
      throw new UnsupportedCapabilityError(connector.dialectName, "supportsReadFusion");
    }
    budget.consume(kind, physicalItems.length, labels, batch.length);
    const itemsWithMeta = attachOptimizerContext(
      physicalItems,
      schemaMetadata,
      optimizerOptions,
    );
    const rawResults = await connector.executeReadBatch(itemsWithMeta);
    resolveDeduplicatedGroups(deduped.groups, rawResults, budget);
  } catch (error: unknown) {
    for (const entry of batch) {
      entry.reject(error);
    }
  }
}
