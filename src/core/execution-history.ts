import { GuardRejectedError } from "./errors/guard-rejected-error.ts";
import { explainQueryError } from "./query-diagnostics.ts";
import type { ExecutionAttempt } from "./types/execution-attempt.ts";
import type { ExecutionPlan } from "./types/execution-plan.ts";
import type { PlanReporter } from "./types/plan-reporter.ts";
import type { SessionMetrics } from "./types/session-metrics.ts";

// Keep operation names like select:orders and auth:member. A low-level
// connector may provide a raw query as a label. Never copy free text here.
function safeName(name: string): string {
  return typeof name === "string" && /^[\p{L}\p{N}_.:-]{1,120}$/u.test(name)
    ? name
    : "[redacted]";
}

function explainAttempt(
  source: ExecutionAttempt["source"],
  operations: ExecutionAttempt["operations"],
) {
  switch (source) {
    case "reads":
      if (operations.some((op) => op.kind === "guard")) {
        return "The session submitted the listed checks and any accompanying reads in one statement.";
      }
      return operations.length > 1
        ? "These reads shared a scheduling window and a round-trip allowance."
        : "One read reached this window. Start independent reads together before awaiting a result.";
    case "writes":
      if (operations.some((op) => op.kind === "snapshot")) {
        return "Snapshot reads see the original table state. Use RETURNING for changed rows.";
      }
      return operations.filter((op) => op.kind === "write").length > 1
        ? "Concurrent independent writes share one atomic statement."
        : "Direct writes dispatch separately unless independent write batching is enabled and eligible calls arrive together.";
    case "mutation":
      return "An explicit mutation plan fixes which checks and steps run together.";
    case "fused":
      return "One compiled stage owns this dispatch. A stage boundary starts a separate trip.";
    case "driver":
      return "The driver refused this operation before dispatch.";
  }
}

/** Internal per-dispatch state. No references to queries, errors, decoders,
 * caller data or the session are retained by a recorded attempt. */
export class PlanAttempt {
  public trip: number | null = null;
  private readonly source: ExecutionAttempt["source"];
  private status: ExecutionAttempt["status"] = "pending";
  private operations: ExecutionAttempt["operations"] = [];
  private readonly optimizations: ExecutionAttempt["optimizations"][number][] = [];
  private failedGuards: readonly string[] = [];
  private diagnostic: ExecutionAttempt["diagnostic"];

  public constructor(source: ExecutionAttempt["source"]) {
    this.source = source;
  }

  public get hasOperations() {
    return this.operations.length > 0;
  }

  public describe(operations: ExecutionAttempt["operations"]): void {
    this.operations = operations.map(({ kind, label }) => ({
      kind,
      label: safeName(label),
    }));
  }

  public optimize(
    kind: ExecutionAttempt["optimizations"][number]["kind"],
    operations: readonly number[],
  ) {
    this.optimizations.push({ kind, operations: [...operations] });
  }

  /** Translate connector input positions to logical calls. Never retain the
   * work items themselves or assume completions arrive in dispatch order. */
  public reporter(offset: number, leaders?: readonly number[]): PlanReporter {
    return (kind, indexes) => {
      this.optimize(
        kind,
        indexes.map((index) => offset + (leaders?.[index] ?? index)),
      );
    };
  }

  public complete(failedGuards: readonly string[] = []): void {
    if (this.status === "pending") {
      this.status = "completed";
    }
    this.failedGuards = failedGuards.map(safeName);
  }

  public deny(names: readonly string[]): void {
    this.fail(new GuardRejectedError(names));
  }

  public fail(error: unknown): void {
    this.diagnostic = explainQueryError(error);
    this.status = this.trip === null ? "rejected" : "failed";
    if (this.diagnostic.code === "guard_rejected") {
      this.status = "denied";
      try {
        if (error instanceof GuardRejectedError) {
          this.failedGuards = error.failedGuards.map(safeName);
        }
      } catch {
        // Observing a driver error must never replace it with an accessor error.
      }
    }
  }

  public snapshot(): ExecutionAttempt {
    return {
      source: this.source,
      trip: this.trip,
      status: this.status,
      explanation:
        this.diagnostic?.reason ?? explainAttempt(this.source, this.operations),
      operations: this.operations.map((op) => ({ ...op })),
      optimizations: this.optimizations.map((opt) => ({
        ...opt,
        operations: [...opt.operations],
      })),
      failedGuards: [...this.failedGuards],
      ...(this.diagnostic ? { diagnostic: { ...this.diagnostic } } : {}),
    };
  }
}

export class ExecutionHistory {
  private readonly attempts: PlanAttempt[] = [];
  private omitted = 0;

  public begin(source: ExecutionAttempt["source"]): PlanAttempt {
    const attempt = new PlanAttempt(source);
    if (this.attempts.length === 64) {
      this.attempts.shift();
      this.omitted++;
    }
    this.attempts.push(attempt);
    return attempt;
  }

  public snapshot(metrics: SessionMetrics): ExecutionPlan {
    return {
      roundTripsUsed: metrics.roundTripsUsed,
      maxRoundTrips: metrics.maxRoundTrips,
      coalescedLookups: metrics.coalescedLookups,
      omittedAttempts: this.omitted,
      attempts: this.attempts.map((attempt) => attempt.snapshot()),
    };
  }
}
