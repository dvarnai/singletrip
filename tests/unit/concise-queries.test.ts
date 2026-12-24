import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  analyzeSingleTripFusion,
  decodeSourceMapLines,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";

const fileName = "service.ts";
const param = "s: import('singletrip/pg').PgSingleTripSession";
const moduleOptIn = '"use singletrip";\n';
const select = 's.db.query("SELECT 1")';
const arrow = "async (" + param + ") => ";

describe("Concise query arrows", () => {
  it.each([
    ["export const load = " + arrow + select + ";", "load"],
    ["export default " + arrow + "await " + select, "default"],
    ["const routes = { lookup: " + arrow + "(" + select + ") };", "lookup"],
    ["const load = (" + arrow + select + ") satisfies Handler;", "load"],
  ])("returns and awaits %s", (source, targetName) => {
    const result = transformSingleTripFused(moduleOptIn + source, { fileName });
    expect(result.report).toMatchObject([
      { file: fileName, line: 2, targetName, status: "fused", estimatedRoundTrips: 1 },
    ]);
    expect(result.code).toContain("__stExecFuse(undefined, [s]");
    expect(result.code).toContain("return await");
    expect(result.code).toContain("hasWrites: false");
    expect(
      ts.transpileModule(result.code, { fileName, reportDiagnostics: true }).diagnostics,
    ).toEqual([]);
  });

  it("preserves the original receiver on a wrapped async class field", () => {
    const source = [
      'import { fused } from "singletrip";',
      "@fused class Service {",
      "  private session: import('singletrip/pg').PgSingleTripSession;",
      "  load = (async () => this.session.db.query('SELECT 1')) satisfies Loader;",
      "}",
    ].join("\n");
    const result = transformSingleTripFused(source, { fileName });
    expect(result.report).toMatchObject([
      { targetName: "Service.load", status: "fused" },
    ]);
    expect(result.code).toContain("__stExecFuse(this, []");
    expect(result.code).toContain("this.session.db.query");
    expect(
      ts.transpileModule(result.code, { fileName, reportDiagnostics: true }).diagnostics,
    ).toEqual([]);
  });

  it("preserves multiline source locations and subsequent code", () => {
    const source = [
      '"use singletrip";',
      "export const load = " + arrow,
      "  s.db.query(",
      '    "SELECT 1",',
      "  );",
      "export const tail = 42;",
    ].join("\r\n");
    const { code, map } = transformSingleTripFused(source, { fileName });
    expect(map?.sourcesContent).toEqual([source]);
    const decoded = map ? decodeSourceMapLines(map) : [];
    for (const [needle, original] of [
      ["s.db.query(", 2],
      ['"SELECT 1"', 3],
      ["export const tail", 5],
    ] as const) {
      const generated = code.split("\n").findIndex((line) => line.includes(needle));
      expect(decoded[generated]?.[0]?.origLine).toBe(original);
    }
  });

  it("classifies writes and memoizes generated identifiers on the return path", () => {
    const source =
      moduleOptIn +
      'import { generateUuidV7 } from "singletrip";\n' +
      "export const add = " +
      arrow +
      's.db.query("INSERT INTO jobs(id) VALUES ($1) RETURNING id", [generateUuidV7()]);';
    const { code } = transformSingleTripFused(source, { fileName });
    expect(code).toContain("hasWrites: true");
    expect(code).toContain('__st.memo("m0", () => generateUuidV7())');
  });

  it.each([
    "notify()",
    "await notify()",
    "42",
    "({ ok: true })",
    "enabled ? " + select + " : null",
    "Promise.all([" + select + "])",
  ])("asks for a block body for %s", (expression) => {
    const source = moduleOptIn + "export const load = " + arrow + expression;
    expect(() => transformSingleTripFused(source, { fileName })).toThrow(/block body/u);
    expect(analyzeSingleTripFusion(source, { fileName })).toMatchObject([
      { targetName: "load", status: "rejected", line: 2 },
    ]);
  });

  it.each([
    ["notify()", /notify/u],
    ["++count", /Mutation may run twice/u],
    ["[1].map(() => Date.now())", /out of callbacks/u],
    [select, /nested or conditional queries/u],
  ] as const)("checks nested effects in a query argument %s", (arg, message) => {
    const source =
      moduleOptIn +
      "export const load = " +
      arrow +
      's.db.query("SELECT $1", [' +
      arg +
      "]);";
    expect(() => transformSingleTripFused(source, { fileName })).toThrow(message);
  });

  it("leaves unmarked arrows and callbacks inside opted-in modules alone", () => {
    const plain = "export const load = " + arrow + select;
    expect(transformSingleTripFused(plain).code).toBe(plain);
    const callback = "items.map(" + arrow + select + ");";
    const result = transformSingleTripFused(moduleOptIn + plain + ";\n" + callback);
    expect(result.code).toContain(callback);
    expect(result.report).toMatchObject([{ status: "fused" }, { status: "skipped" }]);
  });
});
