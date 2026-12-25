import { getBudgetScopes, runWithBudgetScope } from "./ambient-fuse-storage.ts";
import { RoundTripBudgetExceededError } from "./errors/round-trip-budget-exceeded-error.ts";
import { ExecutionHistory } from "./execution-history.ts";
import type { RoundTripRecord } from "./types/round-trip-record.ts";
import type { SessionMetrics } from "./types/session-metrics.ts";

export class RoundTripBudgetTracker {
  public readonly plans = new ExecutionHistory();
  private readonly history: RoundTripRecord[] = [];
  private remainingBaseTrips: number;
  private roundTripsUsed = 0;
  private statementsExecuted = 0;
  private logicalStatements = 0;
  private deduplicatedStatements = 0;
  private readonly allowances = new Map<symbol, { reason: string; remaining: number }>();
  private readonly followUps: { reason: string; remaining: number }[] = [];

  public constructor(configuredMax: number) {
    if (!Number.isInteger(configuredMax) || configuredMax < 0) {
      throw new Error("maxRoundTrips must be a non-negative integer.");
    }
    this.remainingBaseTrips = configuredMax;
  }

  public grantFollowUpBudget(additionalTrips: number, reason: string): void {
    this.followUps.push({ reason, remaining: additionalTrips });
  }

  public async withAdditionalBudget<TResult>(
    additionalTrips: number,
    reason: string,
    action: () => Promise<TResult>,
  ): Promise<TResult> {
    if (!Number.isInteger(additionalTrips) || additionalTrips <= 0) {
      throw new Error("additionalTrips must be a positive integer.");
    }
    if (!reason.trim()) {
      throw new Error("withAdditionalBudget requires a non-empty reason.");
    }
    const scope = Symbol(reason);
    this.allowances.set(scope, { reason, remaining: additionalTrips });
    try {
      return await runWithBudgetScope(scope, action);
    } finally {
      this.allowances.delete(scope);
    }
  }

  private get activeAllowances() {
    return getBudgetScopes().flatMap((scope) => this.allowances.get(scope) ?? []);
  }

  /** Group reads at dispatch time, after expired callback grants have been removed. */
  public readBatchKey(scopes: readonly symbol[]): symbol | undefined {
    if (this.remainingBaseTrips > 0 || this.followUps.length > 0) {
      return undefined;
    }
    // The outermost usable grant identifies the largest group that can share
    // a trip. A reader with no such grant stays in the unscoped group.
    return scopes.findLast((scope) => (this.allowances.get(scope)?.remaining ?? 0) > 0);
  }

  private claimTrip(labels: readonly string[]): string | undefined {
    const active = this.activeAllowances;
    // Inside a callback spend the normal budget, then the innermost grant.
    // Outside it, the next trip keeps its explicit follow-up reason.
    const followUp = this.followUps[0];
    if (this.remainingBaseTrips > 0 && (active.length > 0 || !followUp)) {
      this.remainingBaseTrips -= 1;
      return active[0]?.reason;
    }
    const grant = active.find((scope) => scope.remaining > 0);
    if (grant) {
      grant.remaining -= 1;
      return grant.reason;
    }
    if (followUp) {
      followUp.remaining -= 1;
      if (followUp.remaining === 0) {
        this.followUps.shift();
      }
      return followUp.reason;
    }
    throw new RoundTripBudgetExceededError({
      maxRoundTrips: this.roundTripsUsed,
      roundTripsUsed: this.roundTripsUsed,
      attemptedLabels: labels,
      history: [...this.history],
    });
  }

  public consume(
    kind: RoundTripRecord["kind"],
    statementCount: number,
    labels: readonly string[],
    logicalCount?: number,
  ): number {
    const effectiveReason = this.claimTrip(labels);
    const effectiveLogical = logicalCount ?? statementCount;
    this.roundTripsUsed += 1;
    this.statementsExecuted += statementCount;
    this.logicalStatements += effectiveLogical;
    if (effectiveLogical > statementCount) {
      this.deduplicatedStatements += effectiveLogical - statementCount;
    }
    this.history.push({
      index: this.roundTripsUsed,
      kind,
      statementCount,
      labels,
      ...(effectiveReason ? { allowanceReason: effectiveReason } : {}),
    });
    return this.roundTripsUsed;
  }

  public recordDeduplicatedLogicalOnly(savedCount: number): void {
    if (savedCount <= 0) {
      return;
    }
    this.logicalStatements += savedCount;
    this.deduplicatedStatements += savedCount;
  }

  public recordAdditionalSavings(savedPhysicalStatements: number): void {
    if (savedPhysicalStatements <= 0) {
      return;
    }
    this.statementsExecuted = Math.max(
      1,
      this.statementsExecuted - savedPhysicalStatements,
    );
    this.deduplicatedStatements += savedPhysicalStatements;
  }

  public snapshot(dialect: string, coalescedLookups: number): SessionMetrics {
    return {
      dialect,
      roundTripsUsed: this.roundTripsUsed,
      maxRoundTrips: [...this.activeAllowances, ...this.followUps].reduce(
        (total, grant) => total + grant.remaining,
        this.roundTripsUsed + this.remainingBaseTrips,
      ),
      statementsExecuted: this.statementsExecuted,
      logicalStatements: this.logicalStatements,
      deduplicatedStatements: this.deduplicatedStatements,
      coalescedLookups,
      history: [...this.history],
    };
  }
}
