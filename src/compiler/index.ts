export {
  singleTripEsbuildPlugin,
  singleTripRollupPlugin,
  singleTripVitePlugin,
} from "./bundler-plugins.ts";
export type { EsbuildPluginBuild } from "./interfaces/esbuild-plugin-build.ts";
export type { SingleTripEsbuildPlugin } from "./interfaces/single-trip-esbuild-plugin.ts";
export type { SingleTripRollupPlugin } from "./interfaces/single-trip-rollup-plugin.ts";
export type { SingleTripVitePlugin } from "./interfaces/single-trip-vite-plugin.ts";
export { registerSingleTripHooks } from "./register-hooks.ts";
export {
  composeV3SourceMaps,
  decodeSourceMapLines,
  encodeInlineSourceMapComment,
} from "./source-map-v3.ts";
export type { FusionReportEntry } from "./interfaces/fusion-report-entry.ts";
export { analyzeSingleTripFusion, transformSingleTripFused } from "./transform-fused.ts";
export type { BundlerPluginOptions } from "./types/bundler-plugin-options.ts";
export type { CompilerDiagnostic } from "./types/compiler-diagnostic.ts";
export type { DecodedSourceMapAnchor } from "./types/decoded-source-map-anchor.ts";
export type { RegisterHooksOptions } from "./types/register-hooks-options.ts";
export type { SourceMapV3 } from "./types/source-map-v3.ts";
export type { TransformFusedOptions } from "./types/transform-fused-options.ts";
export type { TransformFusedResult } from "./types/transform-fused-result.ts";
