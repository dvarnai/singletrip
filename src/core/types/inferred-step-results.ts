import type { MutationStepDescriptor } from "../interfaces/mutation-step-descriptor.ts";

export type InferredStepResults<
  TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>>,
> = {
  readonly [K in keyof TSteps]: TSteps[K] extends MutationStepDescriptor<infer TResult>
    ? TResult
    : never;
};
