import { describe, expect, it } from "vitest";
import {
  decodeSourceMapLines,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

const query = 's.db.query("SELECT id FROM items WHERE id = $1", [id])';

function compile(body: string, type = "readonly number[]") {
  const source = [
    'import type { PgSingleTripSession } from "singletrip/pg";',
    "",
    "export async function run(s: PgSingleTripSession, ids: " + type + ") {",
    '"use singletrip";',
    body,
    "}",
  ].join("\n");
  return transformSingleTripFused(source, { fileName: "batch.ts" });
}

describe("Read batches from caller input", () => {
  it.each([
    "return Promise.all(ids.map(id => " + query + "));",
    "return Promise.all(ids.map(async id => (await " + query + ").rows[0]));",
    "return Promise.all(ids.map(async id => {const result = await " +
      query +
      "; return result.rows;}));",
    "const keys = ids; const rows = await Promise.all(keys.map(async id => await " +
      query +
      ")); return rows;",
    "const keys = [1,2,1] as const; return Promise.all(keys.map(id => { return " +
      query +
      "; }));",
    "for (const id of ids) await " + query + ";",
    "const out = []; for (const id of [3,2,1]) {out.push(await " +
      query +
      ");} return out;",
    "const out = []; for (const id of ids) {out.push((await " +
      query +
      ").rows[0]);} return out;",
  ])("captures one read stage for %s", (source) => {
    const result = compile(source);
    expect(result.report[0]).toMatchObject({ status: "fused", estimatedRoundTrips: 1 });
    expect(result.code).toContain("__stAssertStandalone(");
    expect(result.code).toContain('__st.memo("batch", () => __st.batchInputs(');
    expect(result.code).toContain("hasWrites: false");
  });

  it("preserves source lines including a mapped query and the closing brace", () => {
    const result = compile(
      "return Promise.all(\n  ids.map(id =>\n    " + query + "\n  )\n);",
      "ReadonlyArray<number>",
    );
    const lines = result.map ? decodeSourceMapLines(result.map) : [];
    const generated = result.code
      .split("\n")
      .findIndex((line) => line.includes("SELECT id"));
    expect(lines[generated]?.[0]?.origLine).toBe(6);
    expect(lines.at(-1)?.[0]?.origLine).toBe(9);
  });

  it.each([
    's.db.query("UPDATE items SET n=0 WHERE id=$1",[id])',
    's.db.query("SELECT random() WHERE $1 > 0",[id])',
    's.db.query("SELECT side_effect($1)",[id])',
    's.db.query("SELECT id FROM items WHERE id=$1 FOR SHARE",[id])',
    's.db.query("SELECT id FROM items WHERE id=$1; SELECT 1",[id])',
    "s.db.query(dynamicSql,[id])",
    's.db.query("SELECT $1",[notify(id)])',
    's.db.query("SELECT $1",[id++])',
    's.db.query("SELECT $1",[id],callback)',
    's.db.query("SELECT $1",[Date.now()])',
    "/* @singletrip-replayable */ lookup(id)",
  ])("refuses an unsafe or unverified lookup %s", (read) => {
    expect(() => compile("return Promise.all(ids.map(id => " + read + "));")).toThrow(
      UnfusableBarrierError,
    );
  });

  it.each([
    "const Promise = fake; return Promise.all(ids.map(id => " + query + "));",
    "return Promise.all(ids.map(id => { log(id); return " + query + "; }));",
    "const rows = await s.db.query('SELECT id FROM items'); return Promise.all(rows.rows.map(id => " +
      query +
      "));",
    "return Promise.all([load()].map(id => " + query + "));",
    "return Promise.all(ids.map(async id => {const result = await " +
      query +
      "; return result.rows[notify()];}));",
    "for (const id of ids) { if (id) await " + query + "; }",
    "for (const id of ids) { external.push(await " + query + "); } return external;",
    "const out = []; for (const id of ids) { const result = await " +
      query +
      "; out.push(other.rows[0]); } return out;",
    "const out = shared; for (const id of ids) { out.push(await " +
      query +
      "); } return out;",
    "const out = []; for (const id of ids) { out.push(await " +
      query +
      "); notify(id); } return out;",
  ])("keeps dynamic control flow and external state outside the batch for %s", (body) => {
    expect(() => compile(body)).toThrow(UnfusableBarrierError);
  });

  it.each(["unknown", "Customer[]", "Iterable<number>"])(
    "rejects unverified inputs of type %s",
    (type) => {
      expect(() =>
        compile("return Promise.all(ids.map(id => " + query + "));", type),
      ).toThrow(UnfusableBarrierError);
    },
  );

  it("rejects a literal batch over the cap at compile time", () => {
    const literal = JSON.stringify(Array.from({ length: 101 }, (_, i) => i));
    expect(() =>
      compile("return Promise.all(" + literal + ".map(id => " + query + "));"),
    ).toThrow(/at most 100/u);
  });

  it("inspects repository SQL even when a read method is visible", () => {
    const compileRepo = (sql: string) =>
      transformSingleTripFused(`
      import type { PgSingleTripSession } from "singletrip/pg";
      class Repo {
        constructor(private readonly s: PgSingleTripSession) {}
        find(id: number) { return this.s.db.query(${JSON.stringify(sql)}, [id]); }
      }
      export async function run(repo: Repo, ids: number[]) {
        "use singletrip";
        return Promise.all(ids.map(id => repo.find(id)));
      }
    `);
    expect(compileRepo("SELECT $1::integer").code).toContain("__st.batchInputs");
    expect(() => compileRepo("SELECT side_effect($1)")).toThrow(UnfusableBarrierError);
  });
});
