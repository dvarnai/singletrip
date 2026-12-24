import type { CompilerDiagnostic } from "./compiler-diagnostic.ts";
import type { SourceMapV3 } from "./source-map-v3.ts";

export type TransformFusedResult = {
  readonly code: string;
  readonly map: SourceMapV3 | null;
  readonly transformed: boolean;
  readonly diagnostics: readonly CompilerDiagnostic[];
};
