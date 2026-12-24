import { readFileSync } from "node:fs";
import moduleApi from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { transformSingleTripFused } from "./transform-fused.ts";
import type { RegisterHooksOptions } from "./types/register-hooks-options.ts";

const SUPPORTED_FILE_EXT = /\.[cm]?[jt]sx?$/u;
const TS_FILE_EXT = /\.[cm]?tsx?$/u;
const DEFAULT_EXCLUDE = /(?:^|[/\\])node_modules(?:[/\\]|$)/u;

let defaultRegistered = false;

function resolveDefaultRuntimeSpecifier(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const coreEntry = path.resolve(selfDir, "../index.ts");
  try {
    readFileSync(coreEntry, "utf8");
    return pathToFileURL(coreEntry).href;
  } catch {
    return "singletrip";
  }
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
      "singletrip/register requires Node.js >= 22.15 with module.registerHooks() support.",
    );
  }

  const exclude = options?.exclude ?? DEFAULT_EXCLUDE;
  const runtimeSpecifier =
    options?.runtimeImportSpecifier ?? resolveDefaultRuntimeSpecifier();

  registerHooksFn({
    load(url, context, nextLoad) {
      if (!url.startsWith("file:")) {
        return nextLoad(url, context) as {
          readonly format: string;
          readonly source: string;
        };
      }

      const cleanUrl = url.split("?")[0] ?? url;
      const filePath = fileURLToPath(cleanUrl);
      if (!SUPPORTED_FILE_EXT.test(filePath) || exclude.test(filePath)) {
        return nextLoad(url, context) as {
          readonly format: string;
          readonly source: string;
        };
      }

      const rawSource = readFileSync(filePath, "utf8");
      if (!rawSource.includes("fused") && !rawSource.includes("use singletrip")) {
        return nextLoad(url, context) as {
          readonly format: string;
          readonly source: string;
        };
      }

      const transformed = transformSingleTripFused(rawSource, {
        fileName: filePath,
        runtimeImportSpecifier: runtimeSpecifier,
      });

      if (!transformed.transformed) {
        return nextLoad(url, context) as {
          readonly format: string;
          readonly source: string;
        };
      }

      if (TS_FILE_EXT.test(filePath)) {
        const transpiled = ts.transpileModule(transformed.code, {
          fileName: filePath,
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            verbatimModuleSyntax: true,
            sourceMap: false,
          },
        });
        return {
          format: "module",
          shortCircuit: true,
          source: transpiled.outputText,
        };
      }

      return {
        format: "module",
        shortCircuit: true,
        source: transformed.code,
      };
    },
  });
}
