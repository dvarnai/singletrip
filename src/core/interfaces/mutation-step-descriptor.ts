import type { MutationStepSpec } from "../types/mutation-step-spec.ts";

export interface MutationStepDescriptor<TResult> {
  toMutationStepSpec(name: string): MutationStepSpec<TResult>;
}
