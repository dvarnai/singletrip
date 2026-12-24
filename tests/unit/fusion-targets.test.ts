import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  analyzeSingleTripFusion,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";
import type { FusionReportEntry } from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

const fileName = "src/workflows.ts";
const param = "s: import('singletrip/pg').PgSingleTripSession";
const read = "s.db.query('SELECT 1')";
const update = "s.db.query('UPDATE widgets SET value = 2')";
const fn = "async (" + param + ") => { return " + read + "; }";

describe("Explicit opt-ins cannot disappear", () => {
  it.each([
    ['function bad() { "use singletrip"; }', /async function/u],
    ["class C { @fused run() {} }", /async function/u],
    [
      "abstract class C { @fused abstract run(): Promise<void>; }",
      /async function|implementation/u,
    ],
    ["class C { @fused async run(): Promise<void>; }", /function body/u],
    ["class C { @fused get value() { return 1; } }", /async method/u],
    ["class C { @fused load = async () => {}; }", /async field/u],
    ['async function* rows() { "use singletrip"; yield 1; }', /non-generator/u],
    ["@fused class C { load = async () => notify(); }", /block body/u],
    ['"use singletrip"; export default async () => notify();', /block body/u],
    ['"use singletrip"; const helper = () => 1;', /No async fusion target/u],
    ["@fused class C { run() {} }", /No async fusion target/u],
    ['async function run(){ { "use singletrip"; } }', /directly/u],
    ['class C { constructor() { "use singletrip"; } }', /directly/u],
    ['async function run(){ "use strict"; "use singletrip"; }', /first/u],
    ['import { x } from "./foo"; "use singletrip"; async function run(){}', /first/u],
    ['async function run(){ "use singletrip"; "use singletrip"; }', /first/u],
    ['"use singletrip: maxStages=0"; async function run(){}', /positive integer/u],
    [
      'async function run(){ "use singletrip: maxStages=six"; }',
      /Invalid fusion directive/u,
    ],
    ['async function run(){ "use singletrip now"; }', /Invalid fusion directive/u],
    [
      'async function outer(){ "use singletrip"; async function inner(){ "use singletrip"; } }',
      /nested fusion targets/u,
    ],
    [
      'class C { @fused async run() { "use singletrip: maxStages=2"; } }',
      /single maxStages/u,
    ],
  ])("diagnoses %s", (source, reason) => {
    const compile = () => transformSingleTripFused(source, { fileName });
    expect(compile).toThrow(UnfusableBarrierError);
    expect(compile).toThrow(reason);
    expect(compile).toThrow("src/workflows.ts:1");
  });

  it.each([
    "@fused({ maxStages: stages })",
    "@fused({ maxStages: 1.1 })",
    "@fused({ maxStages: -2 })",
    "@fused({ maxStages: 0 })",
    "@fused({ maxStages: 9007199254740992 })",
    "@fused({ maxStages: 1, maxStages: 2 })",
    "@fused({ ...defaults })",
    "@fused({ maxStage: 1 })",
    "@fused({ untransformed: 'allow' })",
    "@fused(config)",
    "@fused @fused",
  ])("refuses ambiguous configuration %s", (decorator) => {
    const source = "class Service {\n  " + decorator + " async run() {}\n}";
    expect(() => transformSingleTripFused(source, { fileName })).toThrow(
      "src/workflows.ts:2",
    );
  });

  it.each([
    ["@fused class C { load = " + fn + "; }", "C.load"],
    [
      "@fused class C { load = async function (" +
        param +
        ") { return " +
        read +
        "; }; }",
      "C.load",
    ],
    ['"use singletrip";export const run = (' + fn + ") satisfies Handler;", "run"],
    ['"use singletrip";export default ' + fn, "default"],
    ['"use singletrip";const C = class { run = ' + fn + "; };", "C.run"],
    ['"use singletrip";export const api = { load: ' + fn + " };", "load"],
    [
      "const api = { async read(" +
        param +
        '){ "use singletrip"; return ' +
        read +
        "; } };",
      "read",
    ],
    [
      "const C = class { async read(" +
        param +
        '){ "use singletrip"; return ' +
        read +
        "; } };",
      "C.read",
    ],
    [
      '"use singletrip";export const api = { async load(' +
        param +
        "){return " +
        read +
        ";} };",
      "load",
    ],
  ])("transforms %s", (source, targetName) => {
    const result = transformSingleTripFused(source, { fileName });
    expect(result.transformed).toBe(true);
    expect(result.code).toContain("__stExecFuse(");
    expect(result.report).toMatchObject([
      { file: fileName, line: 1, status: "fused", targetName, estimatedRoundTrips: 1 },
    ]);
    expect(
      ts.transpileModule(result.code, {
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ESNext },
      }).diagnostics,
    ).toEqual([]);
  });

  it.each([
    "const apply = fused; class Service { @apply async run() { notify(); } }",
    "const plan = fused({maxStages: 2}); @plan class Service { async run() { notify(); } }",
    "@(fused) class Service { async run() { notify(); } }",
  ])("checks effects through decorator aliases in %s", (source) => {
    expect(() =>
      transformSingleTripFused('import {fused} from "singletrip";' + source),
    ).toThrow(/notify/u);
  });

  it.each(['("use singletrip")', '"use  singletrip"', '"use SingleTrip"'])(
    "rejects malformed directive %s",
    (statement) => {
      expect(() =>
        transformSingleTripFused("async function run(){" + statement + ";notify();}"),
      ).toThrow(/Invalid fusion directive/u);
    },
  );

  it("leaves other packages' decorators alone", () => {
    const source =
      'import {fused} from "another"; @fused class Service { async run() { notify(); } }';
    expect(transformSingleTripFused(source).transformed).toBe(false);
  });

  it("recognizes a renamed re-export without the word fused in the importing file", () => {
    const root = mkdtempSync(join(tmpdir(), "singletrip-opt-in-"));
    try {
      writeFileSync(
        join(root, "entry.ts"),
        'export { fused as plan } from "singletrip";',
      );
      const source =
        'import { plan } from "./entry.js"; @plan class Service { load = ' + fn + "; }";
      expect(
        transformSingleTripFused(source, { fileName: join(root, "service.ts") })
          .transformed,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the shebang and module directive intact when inserting the runtime", () => {
    const header = '#!/usr/bin/env node\n"use singletrip";';
    const result = transformSingleTripFused(header + "export const load = " + fn + ";");
    expect(result.code.startsWith(header + "\nimport ")).toBe(true);
    expect(result.code).toContain("export const load");
    expect(result.map?.sourcesContent).toEqual([
      header + "export const load = " + fn + ";",
    ]);
  });

  it("checks effects in newly recognized positions", () => {
    for (const source of [
      "@fused class Service { run = async () => { notify(); }; }",
      'const obj = { async run() { "use singletrip"; notify(); } };',
      '"use singletrip";export default async () => { notify(); };',
    ]) {
      expect(() => transformSingleTripFused(source)).toThrow(/notify/u);
    }
  });
});

describe("Fusion report", () => {
  it("counts actual database stages, independent of maxStages or barriers", () => {
    const source = [
      'import { fused, barrier, replayable } from "singletrip";',
      '@fused({ maxStages: 4, untransformed: "error" }) class Workflow {',
      "  sync() { return 1; }",
      "  @barrier async send(){ notify(); }",
      "  @replayable async helper(){ return opaque(); }",
      "  async empty() {}",
      "  async effect() { await this.send(); }",
      "  async read(" + param + ") { await " + read + "; await this.send(); }",
      "  async update(" + param + ") { await " + update + "; return " + read + "; }",
      "}",
      "async function plain() { notify(); }",
    ].join("\n");
    const observed: FusionReportEntry[] = [];
    const result = transformSingleTripFused(source, {
      fileName,
      onReport(entry) {
        observed.push(entry);
      },
    });
    expect(observed).toEqual(result.report);
    expect(analyzeSingleTripFusion(source, { fileName })).toEqual(result.report);
    expect(
      observed.map((e) => [e.targetName, e.status, e.estimatedRoundTrips, e.line]),
    ).toEqual([
      ["Workflow.sync", "skipped", null, 3],
      ["Workflow.send", "skipped", null, 4],
      ["Workflow.helper", "skipped", null, 5],
      ["Workflow.empty", "fused", 0, 6],
      ["Workflow.effect", "fused", 0, 7],
      ["Workflow.read", "fused", 1, 8],
      ["Workflow.update", "fused", 2, 9],
      ["plain", "skipped", null, 11],
    ]);
    expect(observed[1]?.reason).toContain("@barrier");
    expect(observed[2]?.reason).toContain("@replayable");
    expect(observed[4]?.reason).toMatch(/Line 7 .*external barrier/u);
    expect(observed[5]?.reason).toMatch(/Line 8 .*external barrier/u);
    expect(observed[6]?.reason).toMatch(/Line 9 .*fresh snapshot/u);
    expect(observed[7]?.reason).toContain("opt-in");
  });

  it("explains JavaScript boundaries and uncertain helper costs", () => {
    const report = analyzeSingleTripFusion(
      [
        "@fused({ maxStages: 2 }) class Ops {",
        "  async run(" + param + ") {",
        "    const r = await " + read + ";",
        "    if (r.rowCount < 2) return null;",
        "    const result = await " + update + ";",
        "    if (!result.rows.length) return null;",
        "    return result;",
        "  }",
        "  async helper() { return /* @singletrip-replayable */ lookup(); }",
        "}",
      ].join("\n"),
    );
    expect(report[0]?.estimatedRoundTrips).toBe(2);
    expect(report[0]?.reason).toMatch(
      /Line 4 .*before the write.*Line 6 .*after the write/u,
    );
    expect(report[1]?.reason).toContain("may issue no SQL");
  });

  it("locates a rejected wrapper in addition to its caller", () => {
    const report = analyzeSingleTripFusion(
      [
        "class Repo {",
        "  lookup() { if (flag) return something(); return null; }",
        "}",
        "async function run(repo: Repo) {",
        '  "use singletrip";',
        "  return repo.lookup();",
        "}",
      ].join("\n"),
      { fileName },
    );
    expect(report[0]).toMatchObject({ status: "rejected", line: 6 });
    expect(report[0]?.reason).toContain("Cannot infer lookup at " + fileName + ":2");
    expect(report[0]?.reason).toContain("unconditional final return");
  });

  it("reports all rejections and never returns a partially transformed module", () => {
    const source = [
      "@fused class Actions {",
      "  async first() {",
      "    await notify();",
      "  }",
      "  async valid(" + param + ") { return " + read + "; }",
      "  async invalid(" + param + ") { await " + update + ";",
      "    return " + read + "; }",
      "}",
    ].join("\n");
    const observed: FusionReportEntry[] = [];
    const options = {
      fileName,
      onReport: (entry: FusionReportEntry) => observed.push(entry),
    };
    expect(() => transformSingleTripFused(source, options)).toThrow(
      /workflows.ts:3.*notify/u,
    );
    expect(observed).toEqual(analyzeSingleTripFusion(source, { fileName }));
    expect(observed[0]?.reason).toMatch(/notify/u);
    expect(observed[2]?.reason).toMatch(/read after mutation/u);
    expect(observed).toMatchObject([
      {
        targetName: "Actions.first",
        status: "rejected",
        line: 3,
        estimatedRoundTrips: null,
      },
      { targetName: "Actions.valid", status: "fused", line: 5, estimatedRoundTrips: 1 },
      {
        targetName: "Actions.invalid",
        status: "rejected",
        line: 7,
        estimatedRoundTrips: null,
      },
    ]);
  });

  it("leaves unmarked files alone, even when they mention markers", () => {
    for (const prefix of ["", '// @fused\nconst help = "use singletrip";\n']) {
      const source = prefix + "export async function plain() { return notify(); }";
      const result = transformSingleTripFused(source);
      expect(result.transformed).toBe(false);
      expect(result.code).toBe(source);
      expect(result.report).toMatchObject([
        { targetName: "plain", status: "skipped", estimatedRoundTrips: null },
      ]);
    }
  });
});
