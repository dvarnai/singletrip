import type { ExecutionAttempt } from "./execution-attempt.ts";

/** Request-local scheduling history. Includes refusals that spent no budget. */
export type ExecutionPlan = {
  readonly roundTripsUsed: number;
  readonly maxRoundTrips: number;
  readonly coalescedLookups: number;
  readonly omittedAttempts: number;
  readonly attempts: readonly ExecutionAttempt[];
};
