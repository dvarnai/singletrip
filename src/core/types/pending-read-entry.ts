import type { MutationGuardSpec } from "./mutation-guard-spec.ts";
import type { ReadBatchItem } from "./read-batch-item.ts";

export type PendingReadEntry<TResult = unknown> = {
  readonly item: ReadBatchItem<TResult>;
  /** Internal scheduling metadata, never inferred from caller-supplied labels. */
  readonly guardVersion?: number;
  readonly guardCheck?: MutationGuardSpec;
  readonly inGuardedLoad?: boolean;
  readonly resolve: (value: TResult) => void;
  readonly reject: (reason: unknown) => void;
};
