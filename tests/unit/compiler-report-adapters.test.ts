import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { UnfusableBarrierError } from "../../src/index.ts";
import {
  singleTripEsbuildPlugin,
  singleTripRollupPlugin,
  singleTripVitePlugin,
} from "../../src/compiler/index.ts";
import type { FusionReportEntry } from "../../src/compiler/index.ts";
import { nodeSourceFlags } from "../fixtures/node-source-flags.ts";

const runNode = promisify(execFile);
const accepted = [
  "export async function load() {",
  '  "use singletrip";',
  "  return await /* @singletrip-replayable */ lookup();",
  "}",
].join("\n");
const skipped = "export async function ordinary() { return 1; }";
const rejected = [
  "export async function send() {",
  '  "use singletrip";',
  "  await notify();",
  "}",
].join("\n");

async function inDirectory(test: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "singletrip-report-"));
  try {
    await test(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("Compiler reports in build and load hooks", () => {
  it.each([
    ["Vite", singleTripVitePlugin],
    ["Rollup", singleTripRollupPlugin],
  ] as const)(
    "reports each matching module in %s without swallowing rejection",
    (_name, factory) => {
      const report: FusionReportEntry[] = [];
      const include = /.*\.ts$/guy;
      const exclude = /.*ignored\.ts$/guy;
      include.lastIndex = 2;
      exclude.lastIndex = 3;
      const plugin = factory({
        include,
        exclude,
        onReport: (entry) => report.push(entry),
      });
      for (let i = 0; i < 2; i++) {
        expect(plugin.transform(rejected, "routes/ignored.ts")).toBeNull();
      }
      expect(plugin.transform(skipped, "routes/plain.ts?import")).toBeNull();
      expect(plugin.transform(accepted, "routes/load.ts?import")?.code).toContain(
        "__stExecFuse",
      );
      expect(() => plugin.transform(rejected, "routes/bad.ts")).toThrow(
        UnfusableBarrierError,
      );
      expect(report).toMatchObject([
        {
          file: "routes/plain.ts",
          status: "skipped",
          targetName: "ordinary",
          estimatedRoundTrips: null,
        },
        {
          file: "routes/load.ts",
          status: "fused",
          targetName: "load",
          estimatedRoundTrips: 1,
        },
        {
          file: "routes/bad.ts",
          line: 3,
          status: "rejected",
          targetName: "send",
          estimatedRoundTrips: null,
        },
      ]);
      expect(include.lastIndex).toBe(2);
      expect(exclude.lastIndex).toBe(3);
    },
  );

  it("reports accepted and rejected esbuild inputs before the build settles", async () => {
    await inDirectory(async (directory) => {
      const path = join(directory, "input.ts");
      const report: FusionReportEntry[] = [];
      const plugin = singleTripEsbuildPlugin({
        include: /input\.ts$/gu,
        onReport: (entry) => report.push(entry),
      });
      const compile = () =>
        build({
          entryPoints: [path],
          format: "esm",
          logLevel: "silent",
          write: false,
          plugins: [plugin],
        });
      await writeFile(path, accepted);
      const result = await compile();
      expect(result.outputFiles[0]?.text).toContain("__stExecFuse");
      await writeFile(path, rejected);
      await expect(compile()).rejects.toThrow(/notify/u);
      expect(report).toMatchObject([
        { file: path, status: "fused", estimatedRoundTrips: 1 },
        { file: path, status: "rejected", line: 3 },
      ]);
    });
  });

  it("reports loaded Node modules, lowers decorator-only classes and preserves exclusions", async () => {
    await inDirectory(async (directory) => {
      const src = resolve(import.meta.dirname, "../../src");
      const runtime = JSON.stringify(pathToFileURL(join(src, "index.ts")).href);
      const hooks = JSON.stringify(
        pathToFileURL(join(src, "compiler/register-hooks.ts")).href,
      );
      const runner = join(directory, "runner.mjs");
      const localPackage = join(directory, "node_modules", "singletrip");
      await mkdir(localPackage, { recursive: true });
      await writeFile(join(localPackage, "package.json"), '{"exports":"./index.mjs"}');
      await writeFile(
        join(localPackage, "index.mjs"),
        "export { fused, replayable } from " + runtime + ";",
      );
      await writeFile(join(directory, "ignored1.mjs"), rejected);
      await writeFile(join(directory, "ignored2.mjs"), rejected);
      await writeFile(join(directory, "accepted.ts"), accepted);
      await writeFile(join(directory, "ordinary.mjs"), skipped);
      await writeFile(join(directory, "rejected.ts"), rejected);
      await writeFile(
        join(directory, "decorated.ts"),
        [
          'import { fused, replayable } from "singletrip";',
          "@fused",
          'export class Label { @replayable async name(): Promise<string> { return "ready"; } }',
        ].join("\n"),
      );
      await writeFile(
        runner,
        [
          "import " + runtime + ";",
          "import { registerSingleTripHooks } from " + hooks + ";",
          "const report = [];",
          "registerSingleTripHooks({ exclude: /ignored[12]/gu, onReport: entry => report.push(entry) });",
          "await import('./ignored1.mjs');",
          "await import('./ignored2.mjs');",
          "const { Label } = await import('./decorated.ts');",
          "await import('./accepted.ts');",
          "await import('./ordinary.mjs');",
          "let failure;",
          "try { await import('./rejected.ts'); } catch (error) { failure = error.name; }",
          "process.stdout.write(JSON.stringify({ label: await new Label().name(), failure, report }));",
        ].join("\n"),
      );
      const { stdout } = await runNode(process.execPath, [...nodeSourceFlags, runner]);
      expect(JSON.parse(stdout)).toMatchObject({
        label: "ready",
        failure: "UnfusableBarrierError",
        report: [
          { targetName: "Label.name", status: "skipped" },
          { targetName: "load", status: "fused", estimatedRoundTrips: 1 },
          { targetName: "ordinary", status: "skipped" },
          { targetName: "send", status: "rejected", line: 3 },
        ],
      });
    });
  });
});

describe("inspect:fusion", () => {
  const script = resolve(import.meta.dirname, "../../scripts/inspect-fusion.mjs");
  function inspect(...files: string[]) {
    return spawnSync(process.execPath, ["--experimental-strip-types", script, ...files], {
      encoding: "utf8",
    });
  }

  it("returns JSON without executing input and collects all rejected opt-ins across files", async () => {
    await inDirectory(async (directory) => {
      const good = join(directory, "project #1.ts");
      const invalid = join(directory, "broken.ts");
      await writeFile(
        good,
        [accepted, skipped, "throw new Error('do not run');"].join("\n"),
      );
      await writeFile(
        invalid,
        [
          rejected,
          rejected
            .replace("send", "publish")
            .replace("singletrip", "singletrip: maxStages=0"),
        ].join("\n"),
      );
      const result = inspect(good);
      expect(result.status).toBe(0);
      const success: unknown = JSON.parse(result.stdout);
      expect(success).toMatchObject([
        { file: good, targetName: "load", status: "fused", estimatedRoundTrips: 1 },
        { file: good, targetName: "ordinary", status: "skipped" },
      ]);
      const failure = inspect(invalid, good);
      expect(failure.status).toBe(1);
      const report: unknown = JSON.parse(failure.stdout);
      expect(report).toMatchObject([
        { file: invalid, targetName: "send", status: "rejected", line: 3 },
        { file: invalid, targetName: "publish", status: "rejected", line: 6 },
        { file: good, status: "fused" },
        { file: good, status: "skipped" },
      ]);
    });
  });

  it("distinguishes usage and file failures from compiler rejection", () => {
    const usage = inspect();
    expect(usage.status).toBe(2);
    expect(usage.stderr).toMatch(/Usage/u);
    const missing = inspect(join(import.meta.dirname, "absent.ts"));
    expect(missing.status).toBe(2);
    expect(missing.stderr).toMatch(/absent/u);
  });
});
