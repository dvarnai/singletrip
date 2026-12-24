import type { PendingReadEntry } from "./pending-read-entry.ts";
import type { ReadBatchItem } from "./read-batch-item.ts";

export type DeduplicatedReadBatch = {
  readonly physicalItems: readonly ReadBatchItem<readonly unknown[]>[];
  readonly groups: readonly (readonly PendingReadEntry[])[];
  readonly deduplicatedCount: number;
};
