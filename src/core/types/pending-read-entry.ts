import type { ReadBatchItem } from "./read-batch-item.ts";

export type PendingReadEntry<TResult = unknown> = {
  readonly item: ReadBatchItem<TResult>;
  readonly resolve: (value: TResult) => void;
  readonly reject: (reason: unknown) => void;
};
