import { RoundTripBudgetExceededError } from "./errors/round-trip-budget-exceeded-error.ts";
import type { RoundTripRecord } from "./types/round-trip-record.ts";
import type { SessionMetrics } from "./types/session-metrics.ts";

export class RoundTripBudgetTracker {
  private readonly history: RoundTripRecord[] = [];
  private maxRoundTrips: number;
  private roundTripsUsed = 0;
  private statementsExecuted = 0;
  private logicalStatements = 0;
  private deduplicatedStatements = 0;
  private activeAllowanceReason: string | undefined;
  private pendingFollowUpReason: string | undefined;
  private pendingFollowUpRemaining = 0;

  public constructor(configuredMax: number) {
    if (!Number.isInteger(configuredMax) || configuredMax < 0) {
      throw new Error("maxRoundTrips must be a non-negative integer.");
    }
    this.maxRoundTrips = configuredMax;
  }

  public grantFollowUpBudget(additionalTrips: number, reason: string): void {
    this.maxRoundTrips += additionalTrips;
    this.pendingFollowUpReason = reason;
    this.pendingFollowUpRemaining += additionalTrips;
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
    this.maxRoundTrips += additionalTrips;
    const previousReason = this.activeAllowanceReason;
    this.activeAllowanceReason = reason;
    try {
      return await action();
    } finally {
      this.activeAllowanceReason = previousReason;
    }
  }

  public consume(
    kind: RoundTripRecord["kind"],
    statementCount: number,
    labels: readonly string[],
    logicalCount?: number,
  ): void {
    if (this.roundTripsUsed >= this.maxRoundTrips) {
      throw new RoundTripBudgetExceededError({
        maxRoundTrips: this.maxRoundTrips,
        roundTripsUsed: this.roundTripsUsed,
        attemptedLabels: labels,
        history: [...this.history],
      });
    }
    const effectiveLogical = logicalCount ?? statementCount;
    this.roundTripsUsed += 1;
    this.statementsExecuted += statementCount;
    this.logicalStatements += effectiveLogical;
    if (effectiveLogical > statementCount) {
      this.deduplicatedStatements += effectiveLogical - statementCount;
    }
    const effectiveReason = this.activeAllowanceReason ?? this.pendingFollowUpReason;
    if (!this.activeAllowanceReason && this.pendingFollowUpRemaining > 0) {
      this.pendingFollowUpRemaining -= 1;
      if (this.pendingFollowUpRemaining === 0) {
        this.pendingFollowUpReason = undefined;
      }
    }
    this.history.push(
      effectiveReason
        ? {
            index: this.roundTripsUsed,
            kind,
            statementCount,
            labels,
            allowanceReason: effectiveReason,
          }
        : {
            index: this.roundTripsUsed,
            kind,
            statementCount,
            labels,
          },
    );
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
      maxRoundTrips: this.maxRoundTrips,
      statementsExecuted: this.statementsExecuted,
      logicalStatements: this.logicalStatements,
      deduplicatedStatements: this.deduplicatedStatements,
      coalescedLookups,
      history: [...this.history],
    };
  }
}
