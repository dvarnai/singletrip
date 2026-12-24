import { deduplicatePendingReads } from "./batch-read-deduplicator.ts";
import { UnsupportedCapabilityError } from "./errors/unsupported-capability-error.ts";
import type { DatabaseConnector } from "./interfaces/database-connector.ts";
import type { RoundTripBudgetTracker } from "./round-trip-budget-tracker.ts";
import { setColumn } from "./set-column.ts";
import type { BatchOptimizerOptions } from "./types/batch-optimizer-options.ts";
import type { CanonicalReadAst } from "./types/canonical-read-ast.ts";
import type { DeduplicatedReadBatch } from "./types/deduplicated-read-batch.ts";
import type { PendingReadEntry } from "./types/pending-read-entry.ts";
import type { ReadBatchItem } from "./types/read-batch-item.ts";
import type { TableOptimizerMetadata } from "./types/table-optimizer-metadata.ts";

export function adaptCanonicalAstRows(options: {
  readonly leaderRows: readonly unknown[];
  readonly leaderAst: CanonicalReadAst | null;
  readonly leaderMode: "array" | "object";
  readonly followerAst: CanonicalReadAst | null;
  readonly followerMode: "array" | "object";
}): readonly unknown[] {
  const { leaderRows, leaderAst, leaderMode, followerAst, followerMode } = options;
  if (
    !leaderAst ||
    !followerAst ||
    leaderAst.selectAll ||
    followerAst.selectAll ||
    leaderAst.columns.length === 0 ||
    followerAst.columns.length === 0
  ) {
    return leaderRows;
  }

  if (
    leaderMode === followerMode &&
    leaderAst.columns.length === followerAst.columns.length &&
    leaderAst.columns.every(
      (col, idx) =>
        col.columnName === followerAst.columns[idx]?.columnName &&
        col.outputAlias === followerAst.columns[idx].outputAlias,
    )
  ) {
    return leaderRows;
  }

  if (leaderMode === "array") {
    const indexByCol = new Map<string, number>(
      leaderAst.columns.map((col, idx) => [col.columnName, idx]),
    );
    return leaderRows.map((rawRow) => {
      const arr = Array.isArray(rawRow) ? (rawRow as readonly unknown[]) : [];
      if (followerMode === "array") {
        return followerAst.columns.map((fc) => arr[indexByCol.get(fc.columnName) ?? 0]);
      }
      const obj: Record<string, unknown> = {};
      for (const fc of followerAst.columns) {
        setColumn(obj, fc.outputAlias, arr[indexByCol.get(fc.columnName) ?? 0]);
      }
      return obj;
    });
  }

  const aliasByCol = new Map<string, string>(
    leaderAst.columns.map((col) => [col.columnName, col.outputAlias]),
  );
  return leaderRows.map((rawRow) => {
    const rec =
      typeof rawRow === "object" && rawRow !== null
        ? (rawRow as Record<string, unknown>)
        : {};
    if (followerMode === "array") {
      return followerAst.columns.map(
        (fc) => rec[aliasByCol.get(fc.columnName) ?? fc.columnName],
      );
    }
    const obj: Record<string, unknown> = {};
    for (const fc of followerAst.columns) {
      setColumn(obj, fc.outputAlias, rec[aliasByCol.get(fc.columnName) ?? fc.columnName]);
    }
    return obj;
  });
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
  deduped: DeduplicatedReadBatch,
  rawResults: readonly (readonly unknown[])[],
): void {
  if (rawResults.length !== deduped.groups.length || !rawResults.every(Array.isArray)) {
    throw new Error("Expected one row array per read in the batch response.");
  }
  for (const [groupIdx, group] of deduped.groups.entries()) {
    const leader = group[0];
    if (!leader) {
      continue;
    }
    const leaderAst = deduped.entryAsts?.get(leader) ?? null;
    const leaderMode = leader.item.resultMode ?? "object";
    const baseRows = rawResults[groupIdx];
    if (!baseRows) {
      throw new Error("Missing row array in read batch response.");
    }
    for (const entry of group) {
      const adapted =
        entry === leader
          ? baseRows
          : adaptCanonicalAstRows({
              leaderRows: baseRows,
              leaderAst,
              leaderMode,
              followerAst: deduped.entryAsts?.get(entry) ?? null,
              followerMode: entry.item.resultMode ?? "object",
            });
      // A caller's custom parser can fail independently of other consumers.
      try {
        entry.resolve(entry.item.decodeRows(adapted));
      } catch (error: unknown) {
        entry.reject(error);
      }
    }
  }
}

export async function executeOptimizedReadBatchFlush(
  batch: readonly PendingReadEntry[],
  connector: DatabaseConnector,
  budget: RoundTripBudgetTracker,
  schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>>,
  optimizerOptions: BatchOptimizerOptions | undefined,
): Promise<void> {
  try {
    const dedupEnabled = optimizerOptions?.deduplicateExactReads ?? true;
    const deduped = deduplicatePendingReads(batch, dedupEnabled, connector);
    const physicalItems = deduped.physicalItems;
    const labels = physicalItems.map((item) => item.label);
    const kind = physicalItems.length > 1 ? "read-fused" : "read-single";
    if (physicalItems.length > 1 && !connector.capabilities.supportsReadFusion) {
      throw new UnsupportedCapabilityError(connector.dialectName, "supportsReadFusion");
    }
    budget.consume(kind, physicalItems.length, labels, batch.length);
    const itemsWithMeta = attachOptimizerContext(
      physicalItems,
      schemaMetadata,
      optimizerOptions,
    );
    const rawResults = await connector.executeReadBatch(itemsWithMeta, (saved) => {
      budget.recordAdditionalSavings(saved);
    });
    resolveDeduplicatedGroups(deduped, rawResults);
  } catch (error: unknown) {
    for (const entry of batch) {
      entry.reject(error);
    }
  }
}
