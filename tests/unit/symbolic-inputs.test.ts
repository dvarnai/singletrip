import { describe, expect, it } from "vitest";
import { transformSingleTripFused } from "singletrip/compiler";

function compile(body: string) {
  return transformSingleTripFused(`
    async function run(s:import("singletrip/pg").PgSingleTripSession, enabled:boolean) {
      "use singletrip";
      const r=await s.db.query("SELECT n,active FROM items");
      const rows=r.rows;
      const [row]=rows;
      ${body}
    }
  `).code;
}

describe("Computed SQL inputs", () => {
  it.each([
    "const v=rows.length;",
    "const v=row.n + 1;",
    "const v=row.active ? 2 : 3;",
    "const closed = row.active === false; const v=closed ? 'no' : 'yes';",
    "const {length:v}=rows;",
  ])("lowers a direct bound scalar %s", (body) => {
    const code = compile(body + 'return s.db.query("SELECT $1",[v]);');
    expect(code).toMatch(/__st\.(choose|arithmetic|count)\(/u);
  });
  it.each([
    'const v = row.active ? "SELECT 1" : "SELECT 2"; return s.db.query(v);',
    'return s.db.query(row.active ? "SELECT 1" : "SELECT 2");',
    'const v=row.active ? 0 : "x"; return s.db.query("SELECT $1", [v]);',
    'const v=row.n / 2; return s.db.query("SELECT $1",[v]);',
    'const v=Boolean(row.active); return s.db.query("SELECT $1",[v]);',
    'let total=0; for (const r of rows) total += r.n; const v=total; return s.db.query("SELECT $1", [v]);',
    'let i=0; while(i<rows.length){ i++; } return s.db.query("SELECT $1",[i]);',
    'let v=0; if (row.active) v++; return s.db.query("SELECT $1",[v]);',
    'const v=rows[1].n; return s.db.query("SELECT $1",[v]);',
    'const v=row.n || 1; return s.db.query("SELECT $1",[v]);',
    'const v=row.n ?? 1; return s.db.query("SELECT $1",[v]);',
    'const v={ n:row.active?1:0 }; return s.db.query("SELECT $1",[v.n]);',
    'return s.db.query("SELECT $1", [rows.length > 1]);',
  ])("rejects unresolved computation in %s", (body) => {
    expect(() => compile(body)).toThrow(/database-dependent/u);
  });
  it.each([
    "const {rowCount:v}=await s.db.query('SELECT n FROM items');",
    "const {rows:{length:v}}=await s.db.query('SELECT n FROM items');",
    "const {rows:[,other]}=await s.db.query('SELECT n FROM items'); const v=other?.n;",
    "const [,second] = rows; const v=second?.n;",
    "const {1:other}=rows;const v=other?.n;",
    "const v=rows['1']?.n;",
    "const v=rows[`1`]?.n;",
    "const {prop:v=row.n / 2}={};",
    "const v=Math.max(row.n,1);",
    "const v=new Uint8Array([row.n]);",
    "const v=/* @singletrip-replayable */ yes(row.active);",
    "const v=/* @singletrip-replayable */ row.title.toLowerCase();",
    "function yes(){return row.active?1:0;} const v=/* @singletrip-replayable */ yes();",
    "const v=/* @singletrip-replayable */ yes();function yes(){return row.active?1:0;}",
    "const v=`value_${row.n}`;",
  ])("blocks unsafe symbolic writes through %s", (source) => {
    expect(() =>
      compile(source + 'return s.db.query("UPDATE totals SET n=$1",[v]);'),
    ).toThrow(/database-dependent/u);
  });

  it("tracks closures declared before captured queries", () => {
    const source = `async function write(s:import("singletrip/pg").PgSingleTripSession) {
      "use singletrip";
      const take = () => row.active ? 1 : 0;
      const {rows:[row]} = await s.db.query("SELECT active FROM items");
      const v = /* @singletrip-replayable */ take();
      return s.db.query("UPDATE totals SET n=$1",[v]);
    }`;
    expect(() => transformSingleTripFused(source)).toThrow(/database-dependent/u);
  });

  it("explains scalar lowering without counting an additional trip", () => {
    const { report } =
      transformSingleTripFused(`async function count(s:import("singletrip/pg").PgSingleTripSession){
      "use singletrip";
      const r=await s.db.query("SELECT n FROM items");
      return s.db.query("SELECT $1::int",[r.rows.length]);
    }`);
    expect(report[0]?.estimatedRoundTrips).toBe(1);
    expect(report[0]?.reason).toContain("SQL computes a bound parameter");
  });
  it("allows local control flow on real rows after capture", () => {
    expect(
      compile("let n=0; for(const item of rows){ if(item.active) n++; } return n;"),
    ).toContain("if (__st.isCapturing)");
  });
});

describe("Guards cannot use an implicit conversion or a hidden dependency", () => {
  it.each([
    "if (row.n == '1') return null;",
    "if (row.n != '1') return null;",
    "function blocked(){return !row.active;} if (/* @singletrip-replayable */ blocked()) return null;",
    "{var blocked = !row.active;} if (blocked) return null;",
  ])("rejects %s", (source) => {
    expect(() => compile(source + 'return s.db.query("UPDATE totals SET n=1");')).toThrow(
      /before a mutation/u,
    );
  });
});
