import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { MutationPlanSpec } from "../../core/types/mutation-plan-spec.ts";
import { assertPgSnapshotReads } from "./pg-independent-writes.ts";
import { pgTextTypes } from "./pg-text-rows.ts";
import { PgTopLevelWrite } from "./pg-top-level-write.ts";

/** Per-caller command metadata. A singleton uses the native driver command
 * tag. Combined statements return a count cell for each non-returning CTE. */
export class PgBatchWrite extends PgTopLevelWrite {
  public setAffectedRows(cell: unknown): void {
    if (
      typeof cell !== "string" ||
      !/^\d+$/u.test(cell) ||
      !Number.isSafeInteger(Number(cell))
    ) {
      throw new Error("Invalid PostgreSQL affected row count.");
    }
    this.rowCount = Number(cell);
  }
}

/** Automatic writes have no guarded builder. Only ordinary typed driver
 * reads may observe their snapshot, never a guard or explicit plan step. */
export function assertPgBatchShape(plan: MutationPlanSpec): void {
  if (
    plan.guards.length ||
    !plan.steps.length ||
    !plan.steps.every(
      (step) =>
        step.driverOptions?.singletripBatch instanceof PgBatchWrite &&
        step.driverOptions.singletripTopLevel === undefined &&
        step.driverOptions.types === pgTextTypes,
    )
  ) {
    throw new UnsupportedCapabilityError(
      "postgresql",
      "guarded or mixed independent writes",
    );
  }
  if (plan.snapshotReads?.length) {
    for (const read of plan.snapshotReads) {
      if (read.label.startsWith("guard:") || read.driverOptions?.types !== pgTextTypes) {
        throw new UnsupportedCapabilityError(
          "postgresql",
          "guards or untyped queries as snapshot reads",
        );
      }
    }
    assertPgSnapshotReads(plan.snapshotReads, plan.steps);
  }
}
