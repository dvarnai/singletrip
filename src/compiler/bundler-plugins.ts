import { readFile } from "node:fs/promises";
import type { EsbuildPluginBuild } from "./interfaces/esbuild-plugin-build.ts";
import type { SingleTripEsbuildPlugin } from "./interfaces/single-trip-esbuild-plugin.ts";
import type { SingleTripRollupPlugin } from "./interfaces/single-trip-rollup-plugin.ts";
import type { SingleTripVitePlugin } from "./interfaces/single-trip-vite-plugin.ts";
import { transformSingleTripFused } from "./transform-fused.ts";
import type { BundlerPluginOptions } from "./types/bundler-plugin-options.ts";

const DEFAULT_INCLUDE = /\.[cm]?[jt]sx?$/u;
const DEFAULT_EXCLUDE = /(?:^|[/\\])node_modules(?:[/\\]|$)/u;

function cleanModuleId(rawId: string): string {
  const queryIdx = rawId.indexOf("?");
  return queryIdx === -1 ? rawId : rawId.slice(0, queryIdx);
}

function shouldTransformModule(
  filePath: string,
  options?: BundlerPluginOptions,
): boolean {
  const include = options?.include ?? DEFAULT_INCLUDE;
  const exclude = options?.exclude ?? DEFAULT_EXCLUDE;
  if (exclude.test(filePath)) {
    return false;
  }
  return include.test(filePath);
}

function inferEsbuildLoader(filePath: string): "ts" | "tsx" | "js" | "jsx" {
  if (filePath.endsWith(".tsx")) {
    return "tsx";
  }
  if (filePath.endsWith(".jsx")) {
    return "jsx";
  }
  if (/\.[cm]?ts$/u.test(filePath)) {
    return "ts";
  }
  return "js";
}

export function singleTripVitePlugin(
  options?: BundlerPluginOptions,
): SingleTripVitePlugin {
  return {
    name: "singletrip-compiler",
    enforce: "pre",
    transform(code: string, id: string) {
      const cleanId = cleanModuleId(id);
      if (!shouldTransformModule(cleanId, options)) {
        return null;
      }
      const result = transformSingleTripFused(code, {
        fileName: cleanId,
        ...(options?.runtimeImportSpecifier
          ? { runtimeImportSpecifier: options.runtimeImportSpecifier }
          : {}),
      });
      return result.transformed ? { code: result.code, map: null } : null;
    },
  };
}

export function singleTripRollupPlugin(
  options?: BundlerPluginOptions,
): SingleTripRollupPlugin {
  const vite = singleTripVitePlugin(options);
  return {
    name: vite.name,
    transform: (code: string, id: string) => vite.transform(code, id),
  };
}

export function singleTripEsbuildPlugin(
  options?: BundlerPluginOptions,
): SingleTripEsbuildPlugin {
  const filter = options?.include ?? DEFAULT_INCLUDE;
  return {
    name: "singletrip-compiler",
    setup(build: EsbuildPluginBuild): void {
      build.onLoad({ filter }, async (args) => {
        if (!shouldTransformModule(args.path, options)) {
          return null;
        }
        const rawSource = await readFile(args.path, "utf8");
        const result = transformSingleTripFused(rawSource, {
          fileName: args.path,
          ...(options?.runtimeImportSpecifier
            ? { runtimeImportSpecifier: options.runtimeImportSpecifier }
            : {}),
        });
        if (!result.transformed) {
          return null;
        }
        return {
          contents: result.code,
          loader: inferEsbuildLoader(args.path),
        };
      });
    },
  };
}
