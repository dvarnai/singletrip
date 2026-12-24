export type CoalescedBatchLoader<TKey, TValue> = (
  keys: readonly TKey[],
) => Promise<ReadonlyMap<TKey, TValue>>;
