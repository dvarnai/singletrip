import { describe, expect, it } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

const read = "await session.db.query('SELECT 1');";
const barrier = "/* @singletrip-barrier */ captured++;";

function compile(...statements: string[]) {
  const source = [
    'import type { PgSingleTripSession } from "singletrip/pg";',
    "let captured = 0;",
    "export async function run(session: PgSingleTripSession, count: number, state: { value?: number, values?: number[], key?: string }, { amount }: { amount: number }) {",
    '  "use singletrip: maxStages=3";',
    ...statements,
    "}",
  ].join("\r\n");
  return transformSingleTripFused(source, {
    fileName: "routes/counts.ts",
    sourcemap: false,
  }).code;
}

describe("Assignments inside a replayable stage", () => {
  it.each([
    "captured = 1;",
    "count += 1;",
    "amount **= 2;",
    "missingGlobal ||= 1;",
    "state.value ??= 2;",
    "this.value = 1;",
    "const alias = state; alias.value = 2;",
    "++captured;",
    "count--;",
    "state['value']++;",
    "--(count as number);",
    "delete state.value;",
    "delete state?.['value'];",
    "({ captured } = { captured: 1 });",
    "({ key: [count = 1] } = { key: [] });",
    "[, ...state.values] = [1, 2];",
    "({ ...state } = {});",
    "let local; [local = ++captured] = [];",
    "for (count of [1, 2]) {}",
    "for (state.key in state) {}",
    "for ({ value: count } of [state]) {}",
    "for (var count of [1]) {}",
    "var { value: count } = state;",
    "[1].map(() => ++captured);",
    "/* @singletrip-replayable */ log(++captured);",
    "if (count > 0) { /* @singletrip-barrier */ captured++; }",
    "{ let captured = 0; captured++; } captured++;",
  ])("rejects %s", (statement) => {
    expect(() => compile(statement, read)).toThrow(/Mutation may run twice/u);
  });

  it("reports the nested write location and suggests a separate barrier", () => {
    expect.assertions(4);
    try {
      compile("await session.db.query('SELECT $1', [", "  ++captured", "]);");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(UnfusableBarrierError);
      expect(error).toHaveProperty("location", "routes/counts.ts:6");
      expect((error as Error).message).toContain("/* @singletrip-barrier */");
      expect((error as Error).message).not.toContain("SELECT");
    }
  });

  it("checks marked helpers without queries and single-return expressions", () => {
    expect(() => compile("captured++;")).toThrow(UnfusableBarrierError);
    expect(() => compile(read, "return captured++;")).toThrow(UnfusableBarrierError);
  });

  it("accepts local destructuring, shadowed names and post-capture loop variables", () => {
    const code = compile(
      "let { value: total = 0 } = state;",
      "let rest: number[], item: number;",
      "var [offset] = [1]; offset++;",
      "[item, ...rest] = [amount, count];",
      "({ value: total = item } = state);",
      "{ let captured = 0; ++captured; total += captured; }",
      read,
      "for (let index = 0; index < rest.length; index++) { total += rest[index]; }",
      "for (item of rest) { total += item; }",
      "return total;",
    );
    expect(code).toContain("if (__st.isCapturing) { return undefined as never; }");
    expect(code.indexOf("for (let index")).toBeGreaterThan(
      code.indexOf("__st.isCapturing"),
    );
  });

  it("prevents updates to a previous stage's bindings and closures", () => {
    expect(() => compile("let local = 0;", read, barrier, "local++;", read)).toThrow(
      /Mutation may run twice/u,
    );
    expect(() =>
      compile("var local = 0;", read, barrier, "var local = 1;", read),
    ).toThrow(/Mutation may run twice/u);
    expect(() =>
      compile(
        "let local = 0;",
        "const bump = () => ++local;",
        read,
        barrier,
        "/* @singletrip-replayable */ bump();",
        read,
      ),
    ).toThrow(/Mutation may run twice/u);
    expect(() =>
      compile(
        "let local = 0;",
        "await session.db.query('UPDATE widgets SET value = 2');",
        read,
        "local++;",
      ),
    ).toThrow(/Mutation may run twice/u);
  });

  it("leaves an explicit standalone effect between stages and permits fresh locals", () => {
    const code = compile(read, barrier, "let local = 0;", "local++;", read);
    expect(code.match(/captured\+\+;/gu)).toHaveLength(1);
    expect(code).toContain("if (__stStage0.__stEarly)");
    expect(code.indexOf("captured++;")).toBeGreaterThan(
      code.indexOf("if (__stStage0.__stEarly)"),
    );
    expect(code.indexOf("return await __stExecFuse")).toBeGreaterThan(
      code.indexOf("captured++;"),
    );
  });
});
