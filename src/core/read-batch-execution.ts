import { automaticReadGuards } from "./automatic-read-guards.ts";
import type { GuardedReadScope } from "./guarded-read-scope.ts";
import { deduplicatePendingReads } from "./batch-read-deduplicator.ts";
import { UnsupportedCapabilityError } from "./errors/unsupported-capability-error.ts";
import type { DatabaseConnector } from "./interfaces/database-connector.ts";
import type { RoundTripBudgetTracker } from "./round-trip-budget-tracker.ts";
import { adaptCanonicalAstRows } from "./canonical-row-remapper.ts";
import type { PlanAttempt } from "./execution-history.ts";
import type { BatchOptimizerOptions } from "./types/batch-optimizer-options.ts";
import type { PlanReporter } from "./types/plan-reporter.ts";
import type { DeduplicatedReadBatch } from "./types/deduplicated-read-batch.ts";
import type { PendingReadEntry } from "./types/pending-read-entry.ts";
import type { ReadBatchItem } from "./types/read-batch-item.ts";
import type { TableOptimizerMetadata } from "./types/table-optimizer-metadata.ts";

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
  attempt: PlanAttempt,
): void {
  const failedGuards: string[] = [];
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
        const value = entry.item.decodeRows(adapted);
        if (entry.guardCheck && value === false) {
          failedGuards.push(entry.guardCheck.name);
        }
        entry.resolve(value);
      } catch (error: unknown) {
        attempt.fail(error);
        entry.reject(error);
      }
    }
  }
  attempt.complete(failedGuards);
}

function prepareReadDispatch(
  connector: DatabaseConnector,
  items: readonly ReadBatchItem<readonly unknown[]>[],
  automatic: ReturnType<typeof automaticReadGuards>,
  reportPlan: PlanReporter,
) {
  if (!automatic) {
    return (report: (saved: number) => void) =>
      connector.executeReadBatch(items, report, reportPlan);
  }
  if (!connector.prepareGuardedReads) {
    throw new UnsupportedCapabilityError(connector.dialectName, "guarded direct reads");
  }
  const { guards, reads } = automatic;
  return connector.prepareGuardedReads(
    guards,
    items,
    reads.length === items.length ? undefined : reads.map((entry) => entry.item),
    reportPlan,
  );
}

function readReporter(
  attempt: PlanAttempt,
  reads: readonly PendingReadEntry[],
  guards: readonly { readonly name: string }[],
  deduped: DeduplicatedReadBatch,
) {
  attempt.describe([
    ...guards.map((guard) => ({ kind: "guard" as const, label: guard.name })),
    ...reads.map((entry) =>
      entry.guardCheck
        ? { kind: "guard" as const, label: entry.guardCheck.name }
        : { kind: "read" as const, label: entry.item.label },
    ),
  ]);
  if (!deduped.deduplicatedCount) {
    return attempt.reporter(guards.length);
  }
  const positions = new Map(reads.map((read, index) => [read, index]));
  const leaders = deduped.groups.map((group) => {
    const indexes = group.map((entry) => positions.get(entry) ?? -1);
    if (indexes.length > 1) {
      attempt.optimize(
        "deduplication",
        indexes.map((i) => guards.length + i),
      );
    }
    return indexes[0] ?? -1;
  });
  return attempt.reporter(guards.length, leaders);
}

function dispatchLabels(
  connector: DatabaseConnector,
  items: readonly ReadBatchItem[],
  automatic: ReturnType<typeof automaticReadGuards>,
) {
  const labels = items.map((item) => item.label);
  if (automatic) {
    labels.unshift(...automatic.guards.map((guard) => `guard:${guard.name}`));
  }

  if (labels.length > 1 && !connector.capabilities.supportsReadFusion) {
    throw new UnsupportedCapabilityError(connector.dialectName, "supportsReadFusion");
  }
  return labels;
}

export async function executeOptimizedReadBatchFlush(
  batch: readonly PendingReadEntry[],
  connector: DatabaseConnector,
  budget: RoundTripBudgetTracker,
  schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>>,
  optimizerOptions: BatchOptimizerOptions | undefined,
  scope: GuardedReadScope,
): Promise<void> {
  const attempt = budget.plans.begin("reads");
  let guarded = false;
  try {
    const automatic = automaticReadGuards(batch, scope.context);
    const reads = automatic?.reads ?? batch;
    const dedupEnabled = optimizerOptions?.deduplicateExactReads ?? true;
    const deduped = deduplicatePendingReads(reads, dedupEnabled, connector);
    const reportPlan = readReporter(attempt, reads, automatic?.guards ?? [], deduped);
    const items = attachOptimizerContext(
      deduped.physicalItems,
      schemaMetadata,
      optimizerOptions,
    );
    const labels = dispatchLabels(connector, items, automatic);
    const kind = labels.length > 1 ? "read-fused" : "read-single";
    const dispatch = prepareReadDispatch(connector, items, automatic, reportPlan);
    const logical = reads.length + (automatic?.guards.length ?? 0);
    attempt.trip = budget.consume(kind, labels.length, labels, logical);
    guarded = !!automatic;
    const rawResults = await dispatch((saved) => {
      budget.recordAdditionalSavings(saved);
    });
    resolveDeduplicatedGroups(deduped, rawResults, attempt);
    for (const check of automatic?.covered ?? []) {
      check.resolve(true);
    }
  } catch (error: unknown) {
    if (!attempt.hasOperations) {
      attempt.describe(batch.map(({ item }) => ({ kind: "read", label: item.label })));
    }
    attempt.fail(error);
    if (guarded) {
      scope.recordDenial(error);
    }
    for (const entry of batch) {
      entry.reject(error);
    }
  }
}
