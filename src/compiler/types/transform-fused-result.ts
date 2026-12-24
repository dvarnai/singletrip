import type { CompilerDiagnostic } from "./compiler-diagnostic.ts";

export type TransformFusedResult = {
  readonly code: string;
  readonly transformed: boolean;
  readonly diagnostics: readonly CompilerDiagnostic[];
};
