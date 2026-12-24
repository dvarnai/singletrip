import type { MutationGuardSpec } from "./mutation-guard-spec.ts";
import type { MutationStepSpec } from "./mutation-step-spec.ts";

export type MutationPlanSpec = {
  readonly guards: readonly MutationGuardSpec[];
  readonly steps: readonly MutationStepSpec[];
};
