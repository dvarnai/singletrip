import type { TransformFusedOptions } from "./transform-fused-options.ts";

export type BundlerPluginOptions = Omit<TransformFusedOptions, "fileName"> & {
  readonly include?: RegExp;
  readonly exclude?: RegExp;
};
