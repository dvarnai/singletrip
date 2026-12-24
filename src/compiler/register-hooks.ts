import { readFileSync } from "node:fs";
import moduleApi from "node:module";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { mayContainFusion } from "./fusion-opt-in.ts";
import { matchesModule } from "./module-filter.ts";
import { hasContractDecorators } from "./replay-decorators.ts";
import { composeV3SourceMaps, encodeInlineSourceMapComment } from "./source-map-v3.ts";
import { transformSingleTripFused } from "./transform-fused.ts";
import type { RegisterHooksOptions } from "./types/register-hooks-options.ts";
import type { SourceMapV3 } from "./types/source-map-v3.ts";

const SUPPORTED_FILE_EXT = /\.[cm]?[jt]sx?$/u;
const TS_FILE_EXT = /\.[cm]?tsx?$/u;
const DEFAULT_EXCLUDE = /(?:^|[/\\])node_modules(?:[/\\]|$)/u;

let defaultRegistered = false;

function resolveDefaultRuntimeSpecifier(): string {
  const entry = import.meta.url.endsWith(".ts") ? "../index.ts" : "../index.js";
  return new URL(entry, import.meta.url).href;
}

function transpileTransformedFile(
  filePath: string,
  sourceUrl: string,
  code: string,
  upstreamMap: SourceMapV3 | null,
  emitMap: boolean,
): string {
  if (TS_FILE_EXT.test(filePath)) {
    const transpiled = ts.transpileModule(code, {
      fileName: sourceUrl,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true,
        sourceMap: emitMap,
      },
    });
    const stripped = transpiled.outputText.replace(
      /\n?\/\/#\s*sourceMappingURL=[^\n]*$/u,
      "",
    );
    if (emitMap && transpiled.sourceMapText) {
      const tsMap = JSON.parse(transpiled.sourceMapText) as SourceMapV3;
      const map = upstreamMap
        ? composeV3SourceMaps(upstreamMap, tsMap)
        : { ...tsMap, sources: [sourceUrl], sourcesContent: [code] };
      return `${stripped}\n${encodeInlineSourceMapComment(map)}\n`;
    }
    return stripped;
  }
  return emitMap && upstreamMap
    ? `${code}\n${encodeInlineSourceMapComment(upstreamMap)}\n`
    : code;
}

export function registerSingleTripHooks(options?: RegisterHooksOptions): void {
  if (!options && defaultRegistered) {
    return;
  }
  if (!options) {
    defaultRegistered = true;
  }

  const registerHooksFn = (
    moduleApi as unknown as {
      readonly registerHooks?: (hooks: {
        readonly load: (
          url: string,
          context: Record<string, unknown>,
          nextLoad: (
            nextUrl: string,
            nextContext: Record<string, unknown>,
          ) => {
            readonly format?: string | null;
            readonly source?: string | ArrayBuffer | ArrayBufferView;
          },
        ) => {
          readonly format: string;
          readonly shortCircuit?: boolean;
          readonly source: string;
        };
      }) => void;
    }
  ).registerHooks;

  if (typeof registerHooksFn !== "function") {
    throw new Error(
      "singletrip/register requires Node.js 22.15+ on 22.x or 23.5+ for module.registerHooks().",
    );
  }

  const exclude = options?.exclude ?? DEFAULT_EXCLUDE;
  const emitMap = options?.sourcemap ?? true;
  const runtimeSpecifier =
    options?.runtimeImportSpecifier ?? resolveDefaultRuntimeSpecifier();

  if (emitMap && typeof process.setSourceMapsEnabled === "function") {
    process.setSourceMapsEnabled(true);
  }

  registerHooksFn({
    load(url, context, nextLoad) {
      const delegate = () =>
        nextLoad(url, context) as { readonly format: string; readonly source: string };
      if (!url.startsWith("file:")) {
        return delegate();
      }

      const cleanUrl = url.split("?")[0] ?? url;
      const filePath = fileURLToPath(cleanUrl);
      if (!SUPPORTED_FILE_EXT.test(filePath) || matchesModule(exclude, filePath)) {
        return delegate();
      }

      const rawSource = readFileSync(filePath, "utf8");
      if (!options?.onReport && !mayContainFusion(rawSource)) {
        return delegate();
      }
      const sourceUrl = pathToFileURL(filePath).href;
      const transformed = transformSingleTripFused(rawSource, {
        fileName: sourceUrl,
        runtimeImportSpecifier: runtimeSpecifier,
        sourcemap: emitMap,
        ...(options?.onReport ? { onReport: options.onReport } : {}),
      });

      // Repository modules can declare replay contracts without containing
      // a fused workflow. Node's type stripping cannot lower their decorators.
      if (
        !transformed.transformed &&
        !(TS_FILE_EXT.test(filePath) && hasContractDecorators(rawSource, sourceUrl))
      ) {
        return delegate();
      }

      return {
        format: "module",
        shortCircuit: true,
        source: transpileTransformedFile(
          filePath,
          sourceUrl,
          transformed.code,
          transformed.map,
          emitMap,
        ),
      };
    },
  });
}
