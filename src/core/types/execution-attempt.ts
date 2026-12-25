import type { PlanReporter } from "./plan-reporter.ts";

/** One scheduling decision. Operation indexes in optimizations are zero-based. */
export type ExecutionAttempt = {
  readonly source: "reads" | "writes" | "mutation" | "fused" | "driver";
  readonly status: "pending" | "completed" | "denied" | "rejected" | "failed";
  readonly explanation: string;
  /** A trip is charged immediately before dispatch. Null means no charge. */
  readonly trip: number | null;
  readonly operations: readonly {
    readonly kind: "guard" | "read" | "write" | "snapshot";
    readonly label: string;
  }[];
  readonly optimizations: readonly {
    readonly kind: "deduplication" | Parameters<PlanReporter>[0];
    readonly operations: readonly number[];
  }[];
  readonly failedGuards: readonly string[];
  readonly diagnostic?: {
    readonly code: string;
    readonly reason: string;
    readonly hint: string;
  };
};
