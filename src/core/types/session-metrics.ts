import type { RoundTripRecord } from "./round-trip-record.ts";

export type SessionMetrics = {
  readonly dialect: string;
  readonly roundTripsUsed: number;
  readonly maxRoundTrips: number;
  readonly statementsExecuted: number;
  readonly logicalStatements: number;
  readonly deduplicatedStatements: number;
  readonly coalescedLookups: number;
  readonly history: readonly RoundTripRecord[];
};
