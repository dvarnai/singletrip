import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { rollup } from "rollup";
import { describe, expect, it } from "vitest";
import {
  singleTripEsbuildPlugin,
  singleTripRollupPlugin,
} from "../../src/compiler/index.ts";

import { nodeSourceFlags } from "../fixtures/node-source-flags.ts";

const execFileAsync = promisify(execFile);
const runtimeImportSpecifier = pathToFileURL(
  resolve(import.meta.dirname, "../../src/index.ts"),
).href;

const source = [
  `import { SingleTripCoordinator } from ${JSON.stringify(runtimeImportSpecifier)};`,
  "async function load(session) {",
  '  "use singletrip";',
  "  const row = await /* @singletrip-replayable */ session.db.lookup();",
  "  if (!row) {",
  '    throw new Error("Missing project");',
  "  }",
  "}",
  "let calls = 0;",
  "const coordinator = new SingleTripCoordinator({",
  "  capabilities: { supportsUnifiedFusePlan: true },",
  "  async executeUnifiedPlan({ steps }) {",
  "    calls++;",
  "    return { ok: true, failedGuards: [], stepRows: { [steps[0].id]: [] } };",
  "  },",
  "});",
  "const db = { lookup: () => coordinator.enqueueRead({",
  '  label: "lookup", payload: { sql: "SELECT 1", params: [] },',
  "  decodeRows: rows => rows[0],",
  "}) };",
  "try { await load({ coordinator, db }); } catch (error) {",
  "  process.stdout.write(JSON.stringify({ calls, stack: error.stack }));",
  "}",
].join("\n");

async function bundleEsbuild(
  input: string,
  file: string,
  include?: RegExp,
): Promise<void> {
  await build({
    entryPoints: [input],
    logLevel: "silent",
    outfile: file,
    format: "esm",
    platform: "node",
    bundle: true,
    external: [runtimeImportSpecifier],
    plugins: [
      singleTripEsbuildPlugin({
        runtimeImportSpecifier,
        ...(include ? { include } : {}),
      }),
    ],
    sourcemap: true,
  });
}

async function bundleRollup(input: string, file: string): Promise<void> {
  const bundle = await rollup({
    input,
    external: [runtimeImportSpecifier],
    plugins: [singleTripRollupPlugin({ runtimeImportSpecifier })],
  });
  try {
    await bundle.write({ file, format: "es", sourcemap: true });
  } finally {
    await bundle.close();
  }
}

describe("Compiled bundles with source maps", () => {
  it("fails an esbuild bundle when a helper has no replay contract", async () => {
    const directory = await mkdtemp(join(tmpdir(), "singletrip-bundle-"));
    try {
      const input = join(directory, "unsafe.ts");
      await writeFile(input, source.replace("/* @singletrip-replayable */ ", ""));
      await expect(bundleEsbuild(input, join(directory, "bundle.mjs"))).rejects.toThrow(
        /singletrip-replayable/u,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { name: "esbuild", bundle: bundleEsbuild, entry: "projects.ts" },
    {
      name: "esbuild with a JS lookbehind filter",
      bundle: (input: string, file: string) =>
        bundleEsbuild(input, file, /(?<!ignored-)projects\.ts$/u),
      entry: "projects.ts",
    },
    { name: "Rollup", bundle: bundleRollup, entry: "projects.mjs" },
  ])("maps a replay error to the original source in $name", async ({ bundle, entry }) => {
    const directory = await mkdtemp(join(tmpdir(), "singletrip-bundle-"));
    try {
      const input = join(directory, entry);
      const output = join(directory, "bundle.mjs");
      await writeFile(input, source);
      await bundle(input, output);
      const { stdout } = await execFileAsync(process.execPath, [
        ...nodeSourceFlags,
        "--enable-source-maps",
        output,
      ]);
      const result = JSON.parse(stdout) as {
        readonly calls: number;
        readonly stack: string;
      };
      expect(result.calls).toBe(1);
      const [message, frame] = result.stack.split("\n");
      expect(message).toBe("Error: Missing project");
      expect(frame).toContain(`${entry}:6:`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
