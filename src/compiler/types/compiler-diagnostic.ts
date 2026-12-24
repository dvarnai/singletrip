export type CompilerDiagnostic = {
  readonly file: string;
  readonly line: number;
  readonly message: string;
};
