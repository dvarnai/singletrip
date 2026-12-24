import { describe, expect, it } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";

function compile(body: string, stages = 1) {
  return transformSingleTripFused(
    [
      'import type { PgSingleTripSession } from "singletrip/pg";',
      "async function run(session: PgSingleTripSession) {",
      '"use singletrip: maxStages=' + String(stages) + '";',
      body,
      "}",
    ].join("\n"),
  ).code;
}

const read = 'const row = await session.db.query("SELECT 1");';
const check =
  'if (/* @singletrip-replayable */ denied(row)) throw new Error("forbidden");';
const barrier = "/* @singletrip-barrier */ await notify();";

describe("Write classification at a replay boundary", () => {
  it.each([
    "session.mutate(plan)",
    "/* @singletrip-replayable */ session.mutate(plan)",
    "/* @singletrip-replayable */ dealRepo.insert(input)",
    "/* @singletrip-replayable */ repo.update(input)",
    "/* @singletrip-replayable */ repo.create(input)",
    "/* @singletrip-replayable write */ apply(input)",
    "Promise.all([/* @singletrip-replayable write */ apply(input)])",
  ])("enforces guard, barrier and snapshot checks for %s", (call) => {
    const write = "await " + call + ";";
    expect(compile("return " + call + ";")).toContain("hasWrites: true");
    expect(() => compile(read + check + write)).toThrow(/non-SQL JavaScript operation/u);
    expect(() => compile(write + read)).toThrow(/read after mutation/u);
    expect(() => compile(barrier + write)).toThrow(/external barrier/u);
    expect(compile(read + check + write, 2)).toContain("fused:stage-2");
    expect(compile(write + read, 2)).toContain("fused:stage-2");
  });

  it.each([
    "/* trace */ SELECT 1",
    "-- trace\\nWITH first AS (SELECT 'UPDATE something') SELECT * FROM first",
    "WITH first AS (SELECT * FROM jobs FOR UPDATE SKIP LOCKED) SELECT * FROM first",
  ])("keeps a second read in the same stage after %s", (sql) => {
    expect(
      compile("await session.db.query('" + sql.replaceAll("'", "\\'") + "');" + read),
    ).toContain("hasWrites: false");
  });

  it("preserves write checks for a modifying CTE with an outer SELECT", () => {
    expect(() =>
      compile(
        'await session.db.query("WITH changed AS (UPDATE t SET v=1) SELECT 1");' + read,
      ),
    ).toThrow(/read after mutation/u);
  });

  it.each([
    "if (!row) return false; else {}",
    "{ if (!row) return false; }",
    "if (!row) { if (flag) throw new Error(); }",
  ])("refuses unsupported exits before writes in %s", (guard) => {
    expect(() =>
      compile(read + guard + "return /* @singletrip-replayable write */ apply();"),
    ).toThrow(/top-level if/u);
    expect(
      compile(read + guard + "return /* @singletrip-replayable */ lookup();"),
    ).toContain("hasReplayOnlyGuard: true");
  });

  it("does not grant authority based on a write-like name", () => {
    expect(() => compile("await repo.insert(input);")).toThrow(/singletrip-replayable/u);
    expect(() =>
      compile(
        "await Promise.all([session.db.query('SELECT 1'), /* @singletrip-replayable write */ apply(input)]);",
      ),
    ).toThrow();
    expect(() =>
      compile(
        "await /* @singletrip-replayable */ wrap(/* @singletrip-replayable write */ apply(input));",
      ),
    ).toThrow();
  });
});
