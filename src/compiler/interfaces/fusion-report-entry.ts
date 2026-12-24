export interface FusionReportEntry {
  readonly file: string;
  /** One-based declaration line, or the failing line for a rejection. */
  readonly line: number;
  readonly targetName: string;
  readonly status: "fused" | "skipped" | "rejected";
  /** Planned SQL stages if all are reached. Null when there is no plan. */
  readonly estimatedRoundTrips: number | null;
  readonly reason: string;
}
