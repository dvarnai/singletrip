import type { ReadBatchItem } from "../../../core/types/read-batch-item.ts";

export type CoalescedPkBatchPlan = {
  readonly reducedItems: readonly ReadBatchItem[];
  readonly savedPhysicalQueries: number;
  readonly demultiplex: (reducedResults: readonly unknown[]) => readonly unknown[];
};
