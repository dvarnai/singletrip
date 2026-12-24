import type { CoalescedBatchLoader } from "./types/coalesced-batch-loader.ts";
import type { PendingCoalescerBucket } from "./types/pending-coalescer-bucket.ts";

export class KeyCoalescer {
  private readonly buckets = new Map<string, PendingCoalescerBucket>();
  private coalescedCount = 0;

  public get totalCoalescedLookups(): number {
    return this.coalescedCount;
  }

  public get hasPending(): boolean {
    return this.buckets.size > 0;
  }

  public enqueue<TKey, TValue>(
    bucketKey: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
    onFirstEnqueue: () => void,
  ): Promise<TValue | null> {
    const wasEmpty = this.buckets.size === 0;
    let bucket = this.buckets.get(bucketKey) as
      PendingCoalescerBucket<TKey, TValue> | undefined;

    if (!bucket) {
      bucket = {
        loader,
        waiters: new Map(),
      };
      this.buckets.set(bucketKey, bucket as PendingCoalescerBucket);
    } else {
      this.coalescedCount += 1;
    }

    return new Promise<TValue | null>((resolve, reject) => {
      const existingWaiters = bucket.waiters.get(key);
      if (existingWaiters) {
        existingWaiters.push({ resolve, reject });
      } else {
        bucket.waiters.set(key, [{ resolve, reject }]);
      }
      if (wasEmpty) {
        onFirstEnqueue();
      }
    });
  }

  public dispatchAll(): void {
    const snapshot = [...this.buckets.values()];
    this.buckets.clear();

    for (const bucket of snapshot) {
      const keys = [...bucket.waiters.keys()];
      bucket
        .loader(keys)
        .then((resultMap) => {
          for (const [key, waiterList] of bucket.waiters.entries()) {
            const value = resultMap.get(key) ?? null;
            for (const waiter of waiterList) {
              waiter.resolve(value);
            }
          }
        })
        .catch((error: unknown) => {
          for (const waiterList of bucket.waiters.values()) {
            for (const waiter of waiterList) {
              waiter.reject(error);
            }
          }
        });
    }
  }
}
