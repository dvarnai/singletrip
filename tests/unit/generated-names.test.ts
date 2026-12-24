import { describe, expect, it } from "vitest";
import {
  analyzeSingleTripFusion,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";

const query = 's.db.query("SELECT 1")';
const session = 's: import("singletrip/pg").PgSingleTripSession';

function source(body: string, input = "flag: boolean", prelude = "") {
  return [
    prelude,
    "export async function run(" + session + ", " + input + ") {",
    '  "use singletrip";',
    body,
    "}",
  ].join("\n");
}

describe("Generated fusion helper bindings", () => {
  it.each([
    "__stExecFuse",
    "__stAssertStandalone",
    "__stGuard",
    "__st",
    "_args",
    "_this",
  ])("rejects a branch parameter named %s with the original location", (name) => {
    const code = source(
      "if (" + name + ') return s.db.query("SELECT $1", [' + name + "]); return null;",
      name + ": boolean",
    );
    const [entry] = analyzeSingleTripFusion(code);
    expect(entry).toMatchObject({ targetName: "run", status: "rejected", line: 2 });
    expect(entry?.reason).toContain(name);
    expect(() => transformSingleTripFused(code)).toThrow(/Rename the binding/u);
  });

  it.each([
    ["const __stExecFuse = false;", "__stExecFuse"],
    ['import { value as __stGuard } from "./other";', "__stGuard"],
    ["function sibling() { return __stExecFuse; }", "__stExecFuse"],
  ])("rejects import conflicts with %s", (prelude, name) => {
    const code = source("return " + query + ";", undefined, prelude);
    const [entry] = analyzeSingleTripFusion(code);
    expect(entry).toMatchObject({ status: "rejected", line: 1 });
    expect(entry?.reason).toContain(name);
  });

  it.each([
    source('return s.db.query("SELECT $1", [__st]);', "{ __st }: { __st: number }"),
    source('return s.db.query("SELECT $1", [_args]);', undefined, "const _args = 1;"),
    source("const _this = await " + query + "; return _this;"),
    source(
      "const __stExecFuse = flag; if (__stExecFuse) return " + query + "; return null;",
    ),
    source(
      'return Promise.all(__st.map(id => s.db.query("SELECT $1", [id])));',
      "__st: number[]",
    ),
    source(
      'const result = await s.db.query("UPDATE stock SET n=0 RETURNING n"); if (!result) return null; return result;',
      "__stStage0: string",
    ),
    source(
      'const __stEarly = await s.db.query("UPDATE stock SET n=0 RETURNING n"); if (!__stEarly) return null; return __stEarly;',
    ),
  ])("rejects a binding shadowed during capture in %s", (code) => {
    expect(() => transformSingleTripFused(code)).toThrow(/Rename the binding/u);
  });

  it.each([
    source(
      'return s.db.query("SELECT $1 AS __st", [row.__st]);',
      "row: { __st: number }",
    ),
    source('return s.db.query("SELECT $1", [id]);', "{ __st: id }: { __st: number }"),
    source(
      'return Promise.all(ids.map(id => s.db.query("SELECT $1", [id])));',
      "ids: number[]",
      "function sibling(__stGuard: number) { return __stGuard; }",
    ),
    source("return " + query + ";", "__stAssertStandalone: boolean", "const __st = 1;"),
    source("return __st;", "__st: string", "const __stExecFuse = 1;"),
    "class Example { @fused async __stExecFuse(" +
      session +
      ', ids: number[]) { return Promise.all(ids.map(id => s.db.query("SELECT $1", [id]))); } }',
  ])("preserves unrelated scopes and property names in %s", (code) => {
    expect(transformSingleTripFused(code).report[0]?.status).toBe("fused");
  });
});
