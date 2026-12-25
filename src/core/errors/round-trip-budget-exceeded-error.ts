import type { RoundTripRecord } from "../types/round-trip-record.ts";
import { budgetExceeded } from "./query-error-guidance.ts";

export class RoundTripBudgetExceededError extends Error {
  public readonly maxRoundTrips: number;
  public readonly roundTripsUsed: number;
  public readonly attemptedLabels: readonly string[];
  public readonly history: readonly RoundTripRecord[];

  public get hint(): string {
    return budgetExceeded.hint;
  }

  public constructor(options: {
    readonly maxRoundTrips: number;
    readonly roundTripsUsed: number;
    readonly attemptedLabels: readonly string[];
    readonly history: readonly RoundTripRecord[];
  }) {
    const previousSummary = options.history
      .map(
        (record) =>
          `#${String(record.index)} ${record.kind} (${record.labels.join(", ")})`,
      )
      .join("; ");
    super(
      `Database round-trip budget exceeded (budget: ${String(options.maxRoundTrips)}, used: ${String(options.roundTripsUsed)}). ` +
        `Attempted sequential round trip for [${options.attemptedLabels.join(", ")}] after [${previousSummary}]. ` +
        `Combine reads concurrently with Promise.all, coalesce lookups via repositories, compile writes with session.mutate(), ` +
        `or explicitly opt in with session.withAdditionalBudget().`,
    );
    this.name = "RoundTripBudgetExceededError";
    this.maxRoundTrips = options.maxRoundTrips;
    this.roundTripsUsed = options.roundTripsUsed;
    this.attemptedLabels = options.attemptedLabels;
    this.history = options.history;
  }
}
