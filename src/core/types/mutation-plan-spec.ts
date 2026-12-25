import type { MutationGuardSpec } from "./mutation-guard-spec.ts";
import type { MutationStepSpec } from "./mutation-step-spec.ts";
import type { ReadBatchItem } from "./read-batch-item.ts";

export type MutationPlanSpec = {
  readonly snapshotReads?: readonly ReadBatchItem[];
  readonly guards: readonly MutationGuardSpec[];
  readonly steps: readonly MutationStepSpec[];
};
