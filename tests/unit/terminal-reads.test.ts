import { describe, expect, it } from "vitest";
import { analyzeSingleTripFusion, transformSingleTripFused } from "singletrip/compiler";
import { UnfusableBarrierError } from "singletrip";

const left = 's.db.query("SELECT name FROM staff WHERE id=$1", [row.id])';
const right = 's.db.query("SELECT name FROM members WHERE id=$1", [row.id])';

function fixture(body: string, prefix = "") {
  return [
    "async function run(s: import('singletrip/pg').PgSingleTripSession){",
    '  "use singletrip";',
    '  const {rows:[row]} = await s.db.query("SELECT * FROM accounts LIMIT 1");',
    prefix,
    body,
    "}",
  ].join("\n");
}

describe("Terminal read paths", () => {
  it.each([
    "if (row.admin) return LEFT; else return RIGHT;",
    "if (!row.admin) {return await LEFT;} return await RIGHT;",
    "return row.role === 'admin' ? LEFT : RIGHT;",
    "return await (row.admin && row.active ? LEFT : RIGHT);",
    "const admin = row.role === 'admin'; if (admin) return LEFT; return RIGHT;",
  ])("selects just one read at replay for %s", (source) => {
    const result = transformSingleTripFused(
      fixture(source.replace("LEFT", left).replace("RIGHT", right)),
    );
    expect(result.code).toContain("__st.branch(");
    expect(result.code).toContain("__stAssertStandalone(");
    expect(result.report[0]).toMatchObject({ status: "fused", estimatedRoundTrips: 1 });
    expect(result.report[0]?.reason).toContain("terminal reads");
  });

  it.each([
    's.db.query("DELETE FROM staff")',
    's.db.query("SELECT * FROM staff FOR UPDATE")',
    "s.db.query(\"SELECT nextval('seq')\")",
    's.db.query("SELECT $1", [notify()])',
    's.db.query("SELECT $1", [/* @singletrip-replayable */ lookup()])',
    "s.db.query(dynamicSql)",
    "s.db.query('SELECT 1; SELECT 2')",
  ])("rejects an unsafe or unverified arm %s", (arm) => {
    for (const [a, b] of [
      [left, arm],
      [arm, right],
    ] as const) {
      expect(() =>
        transformSingleTripFused(
          fixture("if(row.admin) return " + a + "; return " + b + ";"),
        ),
      ).toThrow(UnfusableBarrierError);
    }
  });

  it("rejects a decision with an effect or an earlier mutation", () => {
    const body = "if(row.admin) return " + left + "; return " + right + ";";
    for (const source of [
      fixture(body.replace("row.admin", "check(row)")),
      fixture(body, 'await s.db.query("DELETE FROM audit");'),
    ]) {
      expect(analyzeSingleTripFusion(source)[0]?.status).toBe("rejected");
    }
  });
});
