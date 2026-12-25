import { untransformedFusion } from "./query-error-guidance.ts";

export class UntransformedFuseError extends Error {
  public readonly targetName: string;

  public get hint(): string {
    return untransformedFusion.hint;
  }

  public constructor(targetName: string) {
    super(
      `Fused target "${targetName}" executed without compile-time transformation. ` +
        `Enable singletrip/compiler (Vite/esbuild/Rollup plugin) or pass { untransformed: "staged" }.`,
    );
    this.name = "UntransformedFuseError";
    this.targetName = targetName;
  }
}
