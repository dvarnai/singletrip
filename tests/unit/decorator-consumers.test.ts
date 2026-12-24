import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { singleTripEsbuildPlugin } from "../../src/compiler/index.ts";
import { nodeSourceFlags } from "../fixtures/node-source-flags.ts";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "../..");
const entry = join(root, "scripts/quality/consumer/decorated-workflow.mts");
const register = pathToFileURL(join(root, "src/compiler/register.ts")).href;

// Keep the same bare imports as a packed application while testing the current
// checkout. A stale dist directory must not provide the decorators or runtime.
function runConsumer(input: string, preload: boolean) {
  const modules = {
    singletrip: pathToFileURL(join(root, "src/index.ts")).href,
    "singletrip/pg": pathToFileURL(join(root, "src/connectors/pg/index.ts")).href,
  };
  const runner = [
    'import { registerHooks } from "node:module";',
    `const modules = new Map(Object.entries(${JSON.stringify(modules)}));`,
    "registerHooks({ resolve(specifier, context, next) {",
    "  const url = modules.get(specifier);",
    "  return url ? { url, shortCircuit: true } : next(specifier, context);",
    "} });",
    `await import(${JSON.stringify(pathToFileURL(input).href)});`,
  ].join("\n");
  return execFileAsync(process.execPath, [
    ...nodeSourceFlags,
    ...(preload ? ["--import", register] : []),
    "--input-type=module",
    "--eval",
    runner,
  ]);
}

describe("Stage 3 contracts in a separate repository module", () => {
  it("runs the consumer's read, guarded write and single barrier through the register hook", async () => {
    await runConsumer(entry, true);
  });

  it("executes the same workflow in a real esbuild bundle without a preload", async () => {
    const directory = await mkdtemp(join(tmpdir(), "singletrip-decorators-"));
    try {
      const output = join(directory, "consumer.mjs");
      await build({
        entryPoints: [entry],
        outfile: output,
        format: "esm",
        platform: "node",
        target: "es2022",
        bundle: true,
        external: ["singletrip"],
        plugins: [singleTripEsbuildPlugin()],
        logLevel: "silent",
      });
      await runConsumer(output, false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['import { replayable as audited } from "singletrip";', "@audited"],
    ['import * as st from "singletrip";', "@st.barrier"],
  ])("maps an error in a decorator-only module using %s", async (binding, marker) => {
    const directory = await mkdtemp(join(tmpdir(), "singletrip contracts #"));
    try {
      const input = join(directory, "dependency.mts");
      const source = [
        binding,
        "class Dependency {",
        "  " + marker,
        "  public async fail(): Promise<never> {",
        '    throw new Error("dependency error");',
        "  }",
        "}",
        "try { await new Dependency().fail(); }",
        "catch (error) { process.stdout.write((error as Error).stack ?? ''); }",
      ];
      await writeFile(input, source.join("\n"));
      const { stdout } = await runConsumer(input, true);
      const [message, frame] = stdout.split("\n");
      expect(message).toBe("Error: dependency error");
      expect(frame).toMatch(/dependency\.mts:5:\d+/u);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
