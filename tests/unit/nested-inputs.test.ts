import { transformSingleTripFused } from "singletrip/compiler";
import { describe, expect, it } from "vitest";

function compile(body: string, input = "data") {
  const { code } = transformSingleTripFused(`
    async function nested(s:import("singletrip/pg").PgSingleTripSession, ${input}) {
      "use singletrip";
      ${body}
    }
  `);
  return code;
}

describe("Nested input provenance", () => {
  it.each([
    "const v=data ? 1 : 0;",
    "const flag=data.active; const v=flag ? 1 : 0;",
    "const {n}=data;const v=n+2;",
    "const v=data.rowCount;",
    "const {length:v}=data;",
    "const {1:v}=data;",
    "const [,v]=data;",
    "const v=data[1];",
    "const v=data['length'];",
    "let v=0; if (data.active) v++;",
    "let v=0; for (const one of data) v++;",
    "const v=Math.max(data,1);",
    "const v=new Uint8Array([data]);",
    "const v=/* @singletrip-replayable */ yes(data.active);",
    "const v=`value_${data.n}`;",
  ])("requires a concrete value for %s", (source) => {
    const body = source + 'return s.db.query("UPDATE totals SET n=$1",[v]);';
    expect(compile(body)).toContain("concreteInputIndices: [1]");
  });

  it("rejects a hoisted closure that hides the source of a bound value", () => {
    const body = `
      const v=/* @singletrip-replayable */ yes();
      function yes(){return data.active?1:0;}
      return s.db.query("UPDATE totals SET n=$1",[v]);
    `;
    expect(() => compile(body)).toThrow(/database-dependent/u);
  });

  it.each([
    "const v=data;",
    "const v=data.id;",
    "const alias=data; const v=alias.id;",
    "const {id:v}=data;",
    "const [row]=data; const v=row.id;",
    "const v=data[0].id;",
  ])("permits unchanged forwarding from %s", (source) => {
    const code = compile(source + 'return s.db.query("SELECT $1::integer",[v]);');
    expect(code).not.toContain("concreteInputIndices");
  });

  it.each([
    "[item]",
    "[,item]",
    "{length:item}",
    "{rowCount:item}",
    "{[key]:item}",
    "{...item}",
    "...item",
    "item=0",
    "{item=1}",
  ])("checks for a standalone invocation of %s", (param) => {
    const code = compile('return s.db.query("SELECT $1::integer",[item]);', param);
    expect(code).toContain("assertStandaloneFusePlan as __stAssertStandalone");
    expect(code).toContain("__stAssertStandalone(");
  });

  it("uses the same flattened positions as the emitted arguments for named dependencies", () => {
    const code = compile(
      'return s.db.query("SELECT $1::integer, $2::integer",[n, flag?1:0]);',
      "{n, state: {flag}}",
    );
    expect(code).toContain("[s, n, flag]");
    expect(code).toContain("concreteInputIndices: [2]");
    expect(code).not.toContain("__stAssertStandalone");
  });
});
