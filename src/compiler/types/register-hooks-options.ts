import type { TransformFusedOptions } from "./transform-fused-options.ts";

export type RegisterHooksOptions = Omit<TransformFusedOptions, "fileName"> & {
  readonly exclude?: RegExp;
};
