import type { EsbuildPluginBuild } from "./esbuild-plugin-build.ts";

export interface SingleTripEsbuildPlugin {
  readonly name: string;
  setup(build: EsbuildPluginBuild): void;
}
