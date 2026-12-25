import type { BatchOptimizerOptions } from "./batch-optimizer-options.ts";
import type { FuseGuardEntry } from "./fuse-guard-entry.ts";
import type { FuseGuardAst } from "./fuse-guard-ast.ts";
import type { FuseSequenceItem } from "./fuse-sequence-item.ts";
import type { FuseStepEntry } from "./fuse-step-entry.ts";
import type { TableOptimizerMetadata } from "./table-optimizer-metadata.ts";

export type UnifiedFusePlanSpec = {
  readonly sourceLocation?: string;
  readonly columnNameResolver?: (jsProperty: string) => string;
  readonly optimizer?: BatchOptimizerOptions;
  readonly schemaMetadata?: Readonly<Record<string, TableOptimizerMetadata>>;
  /** Captured calls represented by an earlier physical step. Diagnostic only. */
  readonly duplicateReads?: readonly {
    readonly leaderId: string;
    readonly label: string;
  }[];
  readonly steps: readonly FuseStepEntry[];
  readonly guards: readonly FuseGuardEntry[];
  readonly sequence: readonly FuseSequenceItem[];
  readonly readBranch?: {
    readonly condition: FuseGuardAst;
    readonly whenTrue: string;
    readonly whenFalse: string;
  };
};
