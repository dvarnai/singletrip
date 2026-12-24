import { SingleTripCoordinator, UnfusableBarrierError } from "singletrip";
import type { UnifiedFusePlanSpec } from "singletrip";
import { SingleTripPgClient } from "singletrip/pg";
import { describe, expect, it, vi } from "vitest";
import {
  decodeSourceMapLines,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";

function request() {
  const dispatch = vi.fn((plan: UnifiedFusePlanSpec) =>
    Promise.resolve({
      ok: true,
      failedGuards: [],
      stepRows: Object.fromEntries(plan.steps.map((step) => [step.id, [{ n: 1 }]])),
    }),
  );
  const coordinator = new SingleTripCoordinator({
    dialectName: "test",
    capabilities: {
      supportsReadFusion: true,
      supportsAtomicMutationPlan: true,
      supportsReturning: true,
      supportsUnifiedFusePlan: true,
    },
    executeUnifiedPlan: dispatch,
    executeReadBatch() {
      throw new Error("Expected a compiled query");
    },
    executeMutationPlan() {
      throw new Error("Expected a compiled mutation");
    },
  });
  return { dispatch, client: new SingleTripPgClient(coordinator) };
}

async function choose(client: SingleTripPgClient, change: boolean) {
  "use singletrip";
  if (change) {
    return await client.query("UPDATE stock SET n=1 RETURNING n");
  } else {
    return client.query("SELECT n FROM stock");
  }
}

async function optional(client: SingleTripPgClient, enabled: boolean) {
  "use singletrip";
  if (!enabled) {
    return null;
  }
  return client.query("SELECT n FROM stock");
}

async function chooseKey(client: SingleTripPgClient, id: number) {
  "use singletrip";
  return id === 1 ? client.query("SELECT 1") : await client.query("SELECT 2");
}

async function byName(client: SingleTripPgClient, kind: string) {
  "use singletrip";
  switch (kind) {
    case "stock":
      return client.query("SELECT n FROM stock");
    case "items":
      return await client.query("SELECT n FROM items");
    default:
      return null;
  }
}

async function nested(client: SingleTripPgClient) {
  "use singletrip";
  return /* @singletrip-replayable */ optional(client, true);
}

const selected = "active";
const modeName = selected;

async function configured(client: SingleTripPgClient, mode: string) {
  "use singletrip";
  const enabled = mode === modeName;
  const allowed = enabled;
  if (allowed) {
    return client.query("SELECT $1::boolean", [enabled]);
  }
  return client.query("SELECT false");
}

function compile(body: string, prefix = "") {
  return transformSingleTripFused(
    [
      ...(prefix ? [prefix] : []),
      'async function run(s:import("singletrip/pg").PgSingleTripSession, flag:boolean, mode:string) {',
      '  "use singletrip";',
      body,
      "}",
      "const tail = 42;",
    ].join("\n"),
  );
}

const read = 's.db.query("SELECT 1")';
const other = 's.db.query("SELECT 2")';

describe("Input decisions before capture", () => {
  it.each(["active", "archived"])(
    "keeps local constants in lexical scope for %s",
    async (mode) => {
      const { client, dispatch } = request();
      await configured(client, mode);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const plan = dispatch.mock.calls[0]?.[0];
      expect(plan?.steps).toHaveLength(1);
      expect(plan?.steps[0]?.payload.params).toEqual(mode === "active" ? [true] : []);
    },
  );

  it("supports immutable module flags and aliases as switch labels", () => {
    const config = 'const selected="active"; const label=selected; const enabled=true;';
    expect(
      compile(`return enabled ? ${read} : ${other};`, config).report[0]?.reason,
    ).toMatch(/input/iu);
    expect(
      compile(`switch(mode){case label:return ${read};default:return ${other};}`, config)
        .report[0]?.reason,
    ).toMatch(/input/iu);
  });

  it("maps a multiline decision-only prelude back to the original source", () => {
    const result = compile(`const enabled =
  mode === "new";
if (enabled) return ${read};
return ${other};`);
    const decoded = result.map ? decodeSourceMapLines(result.map) : [];
    for (const [needle, expected] of [
      ["const enabled", 2],
      ["mode ===", 3],
      ["SELECT 1", 4],
      ["SELECT 2", 5],
      ["const tail", 7],
    ] as const) {
      const generated = result.code
        .split("\n")
        .findIndex((line) => line.includes(needle));
      expect(decoded[generated]?.[0]?.origLine).toBe(expected);
    }
  });

  it.each([
    "let enabled=true;",
    "const options={enabled:true}; const enabled=options.enabled;",
    "const enabled=notify();",
    "const enabled=other; const other=enabled;",
    "const {enabled}=options;",
  ])("rejects unavailable or mutable module flags in %s", (prefix) => {
    expect(() => compile(`if(enabled) return ${read};return ${other};`, prefix)).toThrow(
      UnfusableBarrierError,
    );
  });
  it.each([
    [true, "write", "UPDATE stock"],
    [false, "read", "SELECT n"],
  ] as const)(
    "executes exactly the selected plan for change=%s",
    async (change, kind, sql) => {
      const { client, dispatch } = request();
      await choose(client, change);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const plan = dispatch.mock.calls[0]?.[0];
      expect(plan?.steps).toHaveLength(1);
      expect(plan?.steps[0]?.kind).toBe(kind);
      expect(plan?.steps[0]?.payload.sql).toContain(sql);
    },
  );

  it("can finish without any SQL on an input-only exit", async () => {
    const { client, dispatch } = request();
    expect(await optional(client, false)).toBeNull();
    expect(await byName(client, "other")).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    await optional(client, true);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([1, 2])("selects just one ternary arm for %i", async (id) => {
    const { client, dispatch } = request();
    await chooseKey(client, id);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0].steps[0]?.payload.sql).toContain(
      "SELECT " + String(id),
    );
  });

  it.each(["stock", "items"])("selects just one switch arm for %s", async (name) => {
    const { client, dispatch } = request();
    await byName(client, name);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0].steps[0]?.payload.sql).toContain("FROM " + name);
  });

  it("rejects nested capture before the decision", async () => {
    const { client, dispatch } = request();
    await expect(nested(client)).rejects.toThrow(UnfusableBarrierError);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    `if (flag) return ${read}; return ${other};`,
    `if (!flag || mode === "new") return ${read}; else return false;`,
    `return await (flag ? ${read} : ${other});`,
    `switch(mode){case 'first':return ${read};} return ${other};`,
  ])("reports one worst-case trip for %s", (source) => {
    const result = compile(source);
    expect(result.report[0]).toMatchObject({ status: "fused", estimatedRoundTrips: 1 });
    expect(result.report[0]?.reason).toMatch(/input/iu);
    expect(result.code.indexOf("__stAssertStandalone(")).toBeLessThan(
      result.code.indexOf("__stExecFuse("),
    );
  });

  it("maps both query arms and the subsequent line to their original source", () => {
    const { map, code } = compile(
      ["return flag", "  ? " + read, "  : await " + other + ";"].join("\n"),
    );
    const decoded = map ? decodeSourceMapLines(map) : [];
    for (const [needle, expected] of [
      ["SELECT 1", 3],
      ["SELECT 2", 4],
      ["const tail", 6],
    ] as const) {
      const generated = code.split("\n").findIndex((line) => line.includes(needle));
      expect(decoded[generated]?.[0]?.origLine).toBe(expected);
    }
  });

  it.each([
    `if (unknown) return ${read}; return ${other};`,
    `if (mode.length) return ${read}; return ${other};`,
    `if (send()) return ${read}; return ${other};`,
    `let enabled=flag; if(enabled) return ${read}; return ${other};`,
    `const enabled=send(); if(enabled) return ${read}; return ${other};`,
    `const enabled=options.flag; if(enabled) return ${read}; return ${other};`,
    `const enabled=late; const late=true; if(enabled) return ${read}; return ${other};`,
    `const __stExecFuse=flag; if(__stExecFuse) return ${read}; return ${other};`,
    `if (flag) { notify(); return ${read}; } return ${other};`,
    `if (flag) return ${read}; else return notify();`,
    `return flag ? ${read} : s.db.query("SELECT 2",[notify()]);`,
    `return flag ? ${read} : s.db.query("SELECT 2",[++count]);`,
    `return flag ? ${read} : /* @singletrip-barrier */ ${other};`,
    `if (flag) /* @singletrip-barrier */ return ${read};return ${other};`,
    `if (flag) return ${read};return /* @singletrip-barrier */ null;`,
    `return flag && ${read};`,
    `switch(mode){case "a":return ${read};}`,
    `switch(mode){case send():return ${read};default:return null;}`,
    `for (const x of mode) {return ${read};}`,
  ])("preserves rejection for unsupported or unsafe arms in %s", (body) => {
    expect(() => compile(body)).toThrow(UnfusableBarrierError);
  });
});
