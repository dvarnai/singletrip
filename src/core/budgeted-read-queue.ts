import { getBudgetScopes, runWithBudgetScopes } from "./ambient-fuse-storage.ts";
import type { GuardedReadScope } from "./guarded-read-scope.ts";
import type { MutationGuardSpec } from "./types/mutation-guard-spec.ts";
import type { RoundTripBudgetTracker } from "./round-trip-budget-tracker.ts";
import type { PendingReadEntry } from "./types/pending-read-entry.ts";
import type { ScopedReadEntry } from "./types/scoped-read-entry.ts";

// Dispatch uses the shared allowance, but decoders belong to individual callers.
function bindDecoder(
  entry: PendingReadEntry,
  scopes: readonly symbol[],
): PendingReadEntry {
  if (scopes.length === 0) {
    return entry;
  }
  return {
    ...entry,
    item: {
      ...entry.item,
      decodeRows: (rows) =>
        runWithBudgetScopes(scopes, () => entry.item.decodeRows(rows)),
    },
  };
}

/** The microtask that starts a flush does not own the other callers' allowances. */
export class BudgetedReadQueue {
  private pending: ScopedReadEntry[] = [];
  private readonly guardedReads: GuardedReadScope;

  public constructor(guardedReads: GuardedReadScope) {
    this.guardedReads = guardedReads;
  }

  public takePending(): readonly ScopedReadEntry[] {
    const pending = this.pending;
    this.pending = [];
    return pending;
  }

  public enqueue(
    entry: PendingReadEntry,
    allowSnapshots: boolean,
    guardCheck?: MutationGuardSpec,
  ): void {
    const { item } = entry;
    const inGuardedLoad = this.guardedReads.isActive;
    const canJoinWrites =
      allowSnapshots && !inGuardedLoad && !guardCheck && !item.label.startsWith("guard:");
    this.pending.push({
      ...entry,
      inGuardedLoad,
      guardVersion: this.guardedReads.context.pendingVersion,
      ...(guardCheck ? { guardCheck } : {}),
      item:
        canJoinWrites || this.guardedReads.context.hasPending
          ? { ...item, payload: { ...item.payload, params: item.payload.params.slice() } }
          : item,
      scopes: getBudgetScopes(),
      canJoinWrites,
    });
  }

  public flush(
    budget: RoundTripBudgetTracker,
    dispatch: (batch: readonly PendingReadEntry[]) => Promise<void>,
  ): void {
    const first = this.pending[0];
    if (!first) {
      return;
    }
    const pending = this.takePending();
    if (pending.every((entry) => entry.scopes === first.scopes)) {
      void runWithBudgetScopes(first.scopes, () => dispatch(pending));
      return;
    }

    // Split before deduplication, including when two callers submit identical SQL.
    const groups = new Map<
      symbol | undefined,
      { scopes: readonly symbol[]; entries: PendingReadEntry[] }
    >();
    for (const entry of pending) {
      const key = budget.readBatchKey(entry.scopes);
      const group = groups.get(key);
      const reader = bindDecoder(entry, entry.scopes);
      if (!group) {
        groups.set(key, { scopes: entry.scopes, entries: [reader] });
        continue;
      }
      group.entries.push(reader);
      // The tracker can spend the innermost grant common to every reader,
      // never an inner grant that only one of them can use.
      if (group.scopes !== entry.scopes) {
        group.scopes = group.scopes.filter((scope) => entry.scopes.includes(scope));
      }
    }
    // When the session budget is exhausted the unscoped group must fail
    // against the same history regardless of which caller scheduled first.
    const shared = groups.get(undefined);
    groups.delete(undefined);
    const ordered = shared ? [shared, ...groups.values()] : groups.values();
    for (const group of ordered) {
      void runWithBudgetScopes(group.scopes, () => dispatch(group.entries));
    }
  }
}
