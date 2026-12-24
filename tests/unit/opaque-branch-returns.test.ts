import { describe, expect, it } from "vitest";
import {
  analyzeSingleTripFusion,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

const query = 's.db.query("SELECT 1")';
const calls = ["repo.read()", "/* @singletrip-replayable */ lookup()"];

function workflow(body: string) {
  return `
    import {replayable} from "singletrip";
    class Store {
      @replayable async read(){ return opaqueQuery(); }
      @replayable label(value){ return format(value); }
    }
    async function run(s:import("singletrip/pg").PgSingleTripSession, repo:Store, flag:boolean) {
      "use singletrip: maxStages=2";
      ${body}
    }`;
}

describe.each(calls)("Opaque conditional return %s", (call) => {
  it.each([
    "if (flag) return CALL; return null;",
    "if (flag) {return CALL;} return " + query + ";",
    "if (!flag) return " + query + "; else return CALL;",
    "return flag ? CALL : null;",
    "return flag ? null : CALL;",
    "return flag && CALL;",
    "return CALL || null;",
    "return CALL ?? null;",
    "switch(flag){case true:return CALL; default:return null;}",
    "if (flag) return Promise.all([CALL]); return null;",
    "return await (flag ? CALL : null);",
    "const result = flag ? CALL : null; return result;",
    "if (flag) { const result = CALL; return result; } return null;",
    "const pending = CALL; const other = pending; return flag ? other : null;",
    "let result; if (flag) result = CALL; return result;",
    "const result = flag ? Promise.all([CALL]) : null; return result;",
  ])("rejects %s before dispatch", (body) => {
    const source = workflow(body.replace("CALL", call));
    const target = analyzeSingleTripFusion(source).find(
      (row) => row.targetName === "run",
    );
    expect(target?.status).toBe("rejected");
    expect(target?.reason).toMatch(/conditional|directly|Unknown awaited value/u);
    expect(() => transformSingleTripFused(source)).toThrow(UnfusableBarrierError);
  });

  it.each([
    "const value = await CALL; return flag ? value : null;",
    "return CALL;",
    "return await CALL;",
    "return Promise.all([CALL]);",
  ])("retains a supported direct call in %s", (body) => {
    const result = transformSingleTripFused(workflow(body.replace("CALL", call)));
    expect(
      result.report.find((row) => row.targetName === "run")?.estimatedRoundTrips,
    ).toBe(1);
  });
});

it("keeps local helpers used as predicates, arguments and pure callback results", () => {
  const source = workflow(`
    if (!repo.label(flag)) return null;
    const labels = [1,2].map(n => {return repo.label(n);});
    return s.db.query("SELECT $1",[repo.label(labels)]);
  `);
  expect(transformSingleTripFused(source).code).toContain("__stExecFuse(");
});

it("rejects an opaque return after a real read even when no other query follows", () => {
  const source = workflow(
    "const r=await " +
      query +
      "; if(r.rows.length===0) return /* @singletrip-replayable */ inner(); return r.rows;",
  );
  expect(() => transformSingleTripFused(source)).toThrow(UnfusableBarrierError);
});
