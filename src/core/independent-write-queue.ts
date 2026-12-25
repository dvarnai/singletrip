import { getBudgetScopes, runWithBudgetScopes } from "./ambient-fuse-storage.ts";
import type { ContextGuards } from "./context-guards.ts";
import { GuardRejectedError } from "./errors/guard-rejected-error.ts";
import { UnsupportedCapabilityError } from "./errors/unsupported-capability-error.ts";
import type { PlanAttempt } from "./execution-history.ts";
import type { DatabaseConnector } from "./interfaces/database-connector.ts";
import type { RoundTripBudgetTracker } from "./round-trip-budget-tracker.ts";
import type { MutationPlanSpec } from "./types/mutation-plan-spec.ts";
import type { MutationStepSpec } from "./types/mutation-step-spec.ts";
import type { PendingWriteEntry } from "./types/pending-write-entry.ts";
import type { ScopedReadEntry } from "./types/scoped-read-entry.ts";
import type { SessionOptions } from "./types/session-options.ts";

function commonScopes(
  entries: readonly (PendingWriteEntry | ScopedReadEntry)[],
): readonly symbol[] {
  const first = entries[0]?.scopes ?? [];
  return first.filter((scope) => entries.every((entry) => entry.scopes.includes(scope)));
}

function prepareSteps(
  entries: readonly PendingWriteEntry[],
  reads: readonly ScopedReadEntry[],
  connector: DatabaseConnector,
) {
  if (!connector.capabilities.supportsAtomicMutationPlan) {
    throw new UnsupportedCapabilityError(
      connector.dialectName,
      "supportsAtomicMutationPlan",
    );
  }
  if (entries.length + reads.length > 100) {
    throw new Error(
      "An independent write batch can contain at most 100 statements including snapshot reads.",
    );
  }
  const steps = entries.map(({ step }, index) => {
    // A refused driver call invalidates the window in either arrival order.
    if (step instanceof Error) {
      throw step;
    }
    // Labels repeat for the same table. Each caller needs its own result slot.
    return { ...step, name: `write_${String(index)}`, label: `mutate:${step.name}` };
  });
  return { steps, snapshotReads: reads.map((entry) => entry.item) };
}

function prepareDispatch(connector: DatabaseConnector, plan: MutationPlanSpec) {
  const { guards, steps, snapshotReads = [] } = plan;
  if (guards.length) {
    if (!connector.prepareGuardedWrites) {
      throw new UnsupportedCapabilityError(
        connector.dialectName,
        "guarded direct writes",
      );
    }
    return connector.prepareGuardedWrites(plan);
  }
  if (steps.length > 1 || snapshotReads.length > 0) {
    if (!connector.assertIndependentWrites) {
      throw new UnsupportedCapabilityError(connector.dialectName, "independent writes");
    }
    connector.assertIndependentWrites(steps);
  }
  if (snapshotReads.length) {
    if (!connector.assertSnapshotReads) {
      throw new UnsupportedCapabilityError(
        connector.dialectName,
        "pre-write snapshot reads",
      );
    }
    connector.assertSnapshotReads(snapshotReads, steps);
  }
  return () => connector.executeMutationPlan(plan);
}

// A custom decoder may fail after commit. Reject just that caller and never retry SQL.
function deliver(
  attempt: PlanAttempt,
  entry: PendingWriteEntry | ScopedReadEntry,
  decode: () => unknown,
) {
  try {
    entry.resolve(runWithBudgetScopes(entry.scopes, decode));
  } catch (error: unknown) {
    attempt.fail(error);
    entry.reject(error);
  }
}

/** One atomic group. Never split the writes to fit a budget or retry a failed group. */
export class IndependentWriteQueue {
  private pending: PendingWriteEntry[] = [];

  private readonly contextGuards: ContextGuards;
  private guardVersion = 0;
  public readonly allowPreWriteSnapshotReads: boolean;

  public static forSession(contextGuards: ContextGuards, options?: SessionOptions) {
    const snapshotReads = options?.allowPreWriteSnapshotReads === true;
    if (snapshotReads && options.batchIndependentWrites !== true) {
      throw new Error(
        "allowPreWriteSnapshotReads requires batchIndependentWrites: true.",
      );
    }
    return options?.batchIndependentWrites === true
      ? new IndependentWriteQueue(contextGuards, snapshotReads)
      : undefined;
  }

  public constructor(contextGuards: ContextGuards, allowPreWriteSnapshotReads = false) {
    this.contextGuards = contextGuards;
    this.allowPreWriteSnapshotReads = allowPreWriteSnapshotReads;
  }

  public get hasPending(): boolean {
    return this.pending.length > 0;
  }

  public enqueue<TResult>(step: MutationStepSpec<TResult> | Error): Promise<TResult> {
    if (!this.pending.length) {
      this.guardVersion = this.contextGuards.pendingVersion;
    }
    return new Promise<TResult>((resolve, reject) => {
      this.pending.push({
        step,
        scopes: getBudgetScopes(),
        resolve: resolve as (value: unknown) => void,
        reject,
      });
    });
  }

  public async flush(
    connector: DatabaseConnector,
    budget: RoundTripBudgetTracker,
    reads: readonly ScopedReadEntry[],
  ): Promise<void> {
    const entries = this.pending;
    const guardVersion = this.guardVersion;
    this.pending = [];
    const attempt = budget.plans.begin("writes");
    try {
      if (reads.length && !this.allowPreWriteSnapshotReads) {
        throw new Error(
          "Independent writes cannot share a batch with reads by default. Use session.mutate for guards or allowPreWriteSnapshotReads for independent reads of the old state.",
        );
      }
      if (reads.some((entry) => !entry.canJoinWrites)) {
        throw new Error(
          "Guarded reads cannot share a snapshot batch with direct writes. Use session.mutate with explicit guards instead.",
        );
      }
      const { steps, snapshotReads } = prepareSteps(entries, reads, connector);
      const scopes = commonScopes(reads.length ? [...entries, ...reads] : entries);
      const response = await runWithBudgetScopes(scopes, () => {
        for (const read of reads) {
          this.contextGuards.assertCurrent(read.guardVersion);
        }
        const guards = this.contextGuards.collectForBatch(guardVersion);
        attempt.describe([
          ...guards.map((guard) => ({ kind: "guard" as const, label: guard.name })),
          ...steps.map((step) => ({
            kind: "write" as const,
            label: step.label.slice("mutate:".length),
          })),
          ...snapshotReads.map((item) => ({
            kind: "snapshot" as const,
            label: item.label,
          })),
        ]);
        const plan: MutationPlanSpec = {
          guards,
          steps,
          ...(reads.length ? { snapshotReads } : {}),
        };
        const dispatch = prepareDispatch(connector, plan);
        const labels = [
          ...guards.map((guard) => `guard:${guard.name}`),
          ...steps.map((step) => step.label),
          ...snapshotReads.map((item) => item.label),
        ];
        attempt.trip = budget.consume("mutation-plan", labels.length, labels);
        return dispatch();
      });
      if (!response.ok) {
        throw new GuardRejectedError(response.failedGuards);
      }
      if ((response.snapshotRows?.length ?? 0) !== reads.length) {
        throw new Error(
          "The connector did not return a complete independent write batch.",
        );
      }
      for (const [index, entry] of entries.entries()) {
        const step = steps[index];
        if (!step) {
          throw new Error("Missing independent write step.");
        }
        deliver(attempt, entry, () =>
          step.decodeRows(response.stepRows[step.name] ?? []),
        );
      }
      for (const [index, entry] of reads.entries()) {
        deliver(attempt, entry, () =>
          entry.item.decodeRows(response.snapshotRows?.[index] ?? []),
        );
      }
      attempt.complete();
    } catch (error: unknown) {
      if (!attempt.hasOperations) {
        attempt.describe([
          ...entries.map(({ step }) => ({
            kind: "write" as const,
            label: step instanceof Error ? "refused" : step.name,
          })),
          ...reads.map(({ item }) => ({ kind: "read" as const, label: item.label })),
        ]);
      }
      attempt.fail(error);
      for (const read of reads) {
        read.reject(error);
      }
      for (const entry of entries) {
        // Keep a caller's own driver error (for example forbidden BEGIN)
        // even if another check invalidates the entire window.
        entry.reject(entry.step instanceof Error ? entry.step : error);
      }
    }
  }
}
