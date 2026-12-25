import { getBudgetScopes, runWithBudgetScope } from "./ambient-fuse-storage.ts";
import type { ContextGuards } from "./context-guards.ts";
import { GuardRejectedError } from "./errors/guard-rejected-error.ts";
import type { GuardedReadOutcome } from "./types/guarded-read-outcome.ts";
import type { MutationGuardSpec } from "./types/mutation-guard-spec.ts";

/** Read guards and the load callback execute concurrently. A write inside
 * the callback could commit before the guard result is available. */
export class GuardedReadScope {
  // Use the same context as the budget so deferred coalescer loaders inherit
  // their caller's restriction. This symbol never grants a trip.
  private readonly marker = Symbol("guarded read");

  // A concurrent direct read can turn the shared statement into a gated
  // one. Only translate denials issued by this session into explicit outcomes.
  private readonly denials = new WeakSet<object>();
  public readonly context: ContextGuards;

  public constructor(context: ContextGuards) {
    this.context = context;
  }

  public recordDenial(error: unknown): void {
    try {
      if (error instanceof GuardRejectedError) {
        this.denials.add(error);
      }
    } catch {
      // A revoked proxy can throw during instanceof. Keep the original error.
    }
  }

  public async evaluate<T>(
    guards: readonly MutationGuardSpec[],
    check: (guard: MutationGuardSpec) => Promise<boolean>,
    load: () => Promise<T>,
  ): Promise<GuardedReadOutcome<string, T>> {
    try {
      const checks = guards.map(async (guard) => ({
        name: guard.name,
        passed: await check(guard),
      }));
      const [outcomes, data] = await Promise.all([
        Promise.all(checks),
        guards.length ? runWithBudgetScope(this.marker, load) : load(),
      ]);
      const failedGuards = outcomes.filter((g) => !g.passed).map((g) => g.name);
      return failedGuards.length > 0 ? { ok: false, failedGuards } : { ok: true, data };
    } catch (error: unknown) {
      if (
        typeof error === "object" &&
        error &&
        this.denials.has(error) &&
        error instanceof GuardRejectedError
      ) {
        return { ok: false, failedGuards: error.failedGuards };
      }
      throw error;
    }
  }

  public get isActive(): boolean {
    return getBudgetScopes().includes(this.marker);
  }

  public assertWriteAllowed(): void {
    if (this.isActive) {
      throw new Error(
        "Writes cannot run in a guarded read callback. Use session.mutate with explicit guards instead.",
      );
    }
  }
}
