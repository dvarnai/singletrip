import type { MutationStepDescriptor } from "./mutation-step-descriptor.ts";
import type { CoalescedBatchLoader } from "../types/coalesced-batch-loader.ts";
import type { InferredStepResults } from "../types/inferred-step-results.ts";
import type { MutationOutcome } from "../types/mutation-outcome.ts";
import type { MutationPlanInput } from "../types/mutation-plan-input.ts";
import type { QuerySource } from "../types/query-source.ts";
import type { ReadBatchItem } from "../types/read-batch-item.ts";

export interface FuseInterceptor {
  readonly mode: "capture" | "replay";
  onEnqueueRead<TResult>(
    item: ReadBatchItem<TResult>,
    pendingColumnMap: Readonly<Record<string, string>> | undefined,
    rawSymbolicIntercept: boolean,
  ): Promise<TResult>;
  onCoalesce<TKey, TValue>(
    bucketKey: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null>;
  onMutate<
    TGuards extends Readonly<Record<string, QuerySource>>,
    TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>>,
  >(
    planInput: MutationPlanInput<TGuards, TSteps>,
    pendingColumnMap: Readonly<Record<string, string>> | undefined,
    rawSymbolicIntercept: boolean,
  ): Promise<MutationOutcome<string, InferredStepResults<TSteps>>>;
}
