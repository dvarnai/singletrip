import type { GuardQueryDescriptor } from "../interfaces/guard-query-descriptor.ts";
import type { MutationStepDescriptor } from "../interfaces/mutation-step-descriptor.ts";

export type MutationPlanInput<
  TGuards extends Readonly<Record<string, GuardQueryDescriptor>>,
  TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>>,
> = {
  readonly guards?: TGuards;
  readonly steps: TSteps;
};
