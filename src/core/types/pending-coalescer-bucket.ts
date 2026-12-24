import type { CoalescedBatchLoader } from "./coalesced-batch-loader.ts";

export type PendingCoalescerBucket<TKey = unknown, TValue = unknown> = {
  readonly loader: CoalescedBatchLoader<TKey, TValue>;
  readonly waiters: Map<
    TKey,
    {
      readonly resolve: (value: TValue | null) => void;
      readonly reject: (reason: unknown) => void;
    }[]
  >;
};
