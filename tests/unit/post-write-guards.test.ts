import { describe, expect, it } from "vitest";
import {
  analyzeSingleTripFusion,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";

function source(tail: string, maxStages = 1) {
  return [
    'import type { PgSingleTripSession } from "singletrip/pg";',
    "export async function run(session: PgSingleTripSession, count: number) {",
    '  "use singletrip: maxStages=' + String(maxStages) + '";',
    '  const result = await session.db.query("UPDATE stock SET n = n - 1 WHERE n > 0 RETURNING n");',
    tail,
    "}",
  ].join("\n");
}

describe("Post-write control flow", () => {
  it.each([
    "if (!result) return null;",
    'if (!result.rows[0]) throw new Error("Missing");',
    "if (/* @singletrip-replayable */ empty(result)) return null;",
  ])("checks hydrated results without a guard CTE for %s", (guard) => {
    const { code, report } = transformSingleTripFused(source(guard + "return result;"));
    expect(report[0]).toMatchObject({ status: "fused", estimatedRoundTrips: 1 });
    expect(code).not.toContain("__st.registerGuard");
    expect(code.indexOf(guard)).toBeGreaterThan(
      code.indexOf("if (__stStage0.__stEarly)"),
    );
  });

  it.each(["SELECT n FROM stock", "UPDATE stock SET n = n + 1"])(
    "requires a separate stage for %s after checking the write",
    (sql) => {
      const tail = 'if (!result) return null; return session.db.query("' + sql + '");';
      const [rejected] = analyzeSingleTripFusion(source(tail));
      expect(rejected?.status).toBe("rejected");
      expect(rejected?.reason).toMatch(/2 database stages.*maxStages/u);
      const { code, report } = transformSingleTripFused(source(tail, 2));
      expect(report[0]).toMatchObject({ status: "fused", estimatedRoundTrips: 2 });
      expect(code.indexOf("if (!result)")).toBeGreaterThan(
        code.indexOf("if (__stStage0.__stEarly)"),
      );
      expect(code.indexOf("fused:stage-2")).toBeGreaterThan(code.indexOf("if (!result)"));
    },
  );

  it.each([
    "if (!result) return count++;",
    "if (!result) return null; count++;",
    "if (!result) return null; result.rows[0] = {};",
  ])("keeps mutation validation for %s", (tail) => {
    expect(() => transformSingleTripFused(source(tail))).toThrow(
      /Mutation may run twice/u,
    );
  });
});
