import type { FusionReportEntry } from "../interfaces/fusion-report-entry.ts";
export type TransformFusedOptions = {
  readonly fileName?: string;
  readonly runtimeImportSpecifier?: string;
  readonly sourcemap?: boolean;
  readonly onReport?: (entry: FusionReportEntry) => void;
};
