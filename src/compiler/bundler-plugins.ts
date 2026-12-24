import { readFile } from "node:fs/promises";
import { mayContainFusion } from "./fusion-opt-in.ts";
import type { EsbuildPluginBuild } from "./interfaces/esbuild-plugin-build.ts";
import type { SingleTripEsbuildPlugin } from "./interfaces/single-trip-esbuild-plugin.ts";
import type { SingleTripRollupPlugin } from "./interfaces/single-trip-rollup-plugin.ts";
import type { SingleTripVitePlugin } from "./interfaces/single-trip-vite-plugin.ts";
import { matchesModule } from "./module-filter.ts";
import { encodeInlineSourceMapComment } from "./source-map-v3.ts";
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
  return !matchesModule(exclude, filePath) && matchesModule(include, filePath);
}

function transformModule(code: string, fileName: string, options?: BundlerPluginOptions) {
  if (!options?.onReport && !mayContainFusion(code)) {
    return null;
  }
  const { onReport, runtimeImportSpecifier, sourcemap } = options ?? {};
  return transformSingleTripFused(code, {
    fileName,
    ...(onReport ? { onReport } : {}),
    ...(runtimeImportSpecifier ? { runtimeImportSpecifier } : {}),
    ...(sourcemap !== undefined ? { sourcemap } : {}),
  });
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
      const result = transformModule(code, cleanId, options);
      return result?.transformed ? { code: result.code, map: result.map } : null;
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
  // esbuild converts filters to Go regexes, which reject the JS Unicode flag
  // and lookarounds. Evaluate custom patterns in shouldTransformModule instead.
  const filter = options?.include ? /.*/ : new RegExp(DEFAULT_INCLUDE.source);
  return {
    name: "singletrip-compiler",
    setup(build: EsbuildPluginBuild): void {
      build.onLoad({ filter }, async (args) => {
        if (!shouldTransformModule(args.path, options)) {
          return null;
        }
        const rawSource = await readFile(args.path, "utf8");
        const result = transformModule(rawSource, args.path, options);
        if (!result?.transformed) {
          return null;
        }
        const contents = result.map
          ? `${result.code}\n${encodeInlineSourceMapComment(result.map)}\n`
          : result.code;
        return {
          contents,
          loader: inferEsbuildLoader(args.path),
        };
      });
    },
  };
}
