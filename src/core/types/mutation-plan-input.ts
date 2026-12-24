import type { MutationStepDescriptor } from "../interfaces/mutation-step-descriptor.ts";
import type { QuerySource } from "./query-source.ts";

export type MutationPlanInput<
  TGuards extends Readonly<Record<string, QuerySource>>,
  TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>>,
> = {
  readonly guards?: TGuards;
  readonly steps: TSteps;
};
