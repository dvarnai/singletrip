import type { PlanReporter } from "../../core/types/plan-reporter.ts";
import type { GuardReusePlan } from "./types/guard-reuse-plan.ts";

/** PK groups precede passthrough reads in the reduced envelope. Retain the
 * input coordinates so later guard sharing can refer to the same callers. */
export class PgReadPlanReporter {
  private readonly inputs: (readonly number[])[] = [];
  private readonly report: PlanReporter;

  public constructor(report: PlanReporter) {
    this.report = report;
  }

  public addInput(indexes: readonly number[]): void {
    this.inputs.push(indexes);
  }

  public emit(reuse?: GuardReusePlan | null): void {
    for (const indexes of this.inputs) {
      if (indexes.length > 1) {
        this.report("primary-key-coalescing", indexes);
      }
    }
    if (!reuse) {
      return;
    }
    const shared = new Map<string, number[]>();
    for (const [index, name] of reuse.sharedReadIndices) {
      shared.set(name, [index]);
    }
    for (const [index, guard] of reuse.guardRewrites) {
      shared.get(guard.cteName)?.push(index);
    }
    for (const indexes of shared.values()) {
      const inputs = indexes.flatMap((index) => this.inputs[index] ?? [index]);
      this.report(
        "guard-read-reuse",
        inputs.sort((a, b) => a - b),
      );
    }
  }
}
