import type { FuseGuardEntry } from "./fuse-guard-entry.ts";
import type { FuseSequenceItem } from "./fuse-sequence-item.ts";
import type { FuseStepEntry } from "./fuse-step-entry.ts";

export type UnifiedFusePlanSpec = {
  readonly sourceLocation?: string;
  readonly columnNameResolver?: (jsProperty: string) => string;
  readonly steps: readonly FuseStepEntry[];
  readonly guards: readonly FuseGuardEntry[];
  readonly sequence: readonly FuseSequenceItem[];
};
