import { getBudgetScopes, runWithBudgetScopes } from "./ambient-fuse-storage.ts";
import type { CoalescedBatchLoader } from "./types/coalesced-batch-loader.ts";
import type { PendingCoalescerBucket } from "./types/pending-coalescer-bucket.ts";

export class KeyCoalescer {
  private readonly buckets = new Map<
    readonly symbol[],
    Map<string, PendingCoalescerBucket>
  >();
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
    // A loader can enqueue several queries across awaits. Do not mix keys
    // from callers whose grants differ, even if they request the same key.
    const scopes = getBudgetScopes();
    let scoped = this.buckets.get(scopes);
    if (!scoped) {
      scoped = new Map();
      this.buckets.set(scopes, scoped);
    }
    let bucket = scoped.get(bucketKey) as
      PendingCoalescerBucket<TKey, TValue> | undefined;

    if (!bucket) {
      bucket = {
        loader,
        waiters: new Map(),
      };
      scoped.set(bucketKey, bucket as PendingCoalescerBucket);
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
    const snapshot = [...this.buckets];
    this.buckets.clear();

    for (const [scopes, buckets] of snapshot) {
      runWithBudgetScopes(scopes, () => {
        for (const bucket of buckets.values()) {
          void this.dispatchBucket(bucket);
        }
      });
    }
  }

  private async dispatchBucket(bucket: PendingCoalescerBucket): Promise<void> {
    try {
      const resultMap = await bucket.loader([...bucket.waiters.keys()]);
      for (const [key, waiters] of bucket.waiters) {
        const value = resultMap.get(key) ?? null;
        for (const waiter of waiters) {
          waiter.resolve(value);
        }
      }
    } catch (error: unknown) {
      for (const waiters of bucket.waiters.values()) {
        for (const waiter of waiters) {
          waiter.reject(error);
        }
      }
    }
  }
}
