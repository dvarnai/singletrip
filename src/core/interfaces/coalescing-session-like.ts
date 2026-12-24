import type { SingleTripCoordinator } from "../single-trip-coordinator.ts";
import type { CoalescedBatchLoader } from "../types/coalesced-batch-loader.ts";

export interface CoalescingSessionLike {
  readonly coordinator?: SingleTripCoordinator;
  coalesce<TKey, TValue>(
    bucketKey: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null>;
}
