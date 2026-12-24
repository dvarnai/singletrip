import { describe, expect, it } from "vitest";
import {
  analyzeSingleTripFusion,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";

function source(body: string, stages = 1) {
  return [
    'import type { PgSingleTripSession } from "singletrip/pg";',
    "export async function grant(session: PgSingleTripSession, id: string) {",
    '  "use singletrip: maxStages=' + String(stages) + '";',
    '  const result = await session.db.query("SELECT allowed, state FROM accounts WHERE id = $1", [id]);',
    body,
    '  return session.db.query("UPDATE tally SET n = n + 1 RETURNING n");',
    "}",
  ].join("\n");
}

const row = "const { rows: [account] } = result; if (!account) return null;";

describe("Guard provenance before writes", () => {
  it.each([
    'if (account.state === "closed") return null;',
    'const closed = account.state === "closed"; if (closed) return null;',
    'const active = account.state !== "closed"; const permitted = active && account.allowed; if (!permitted) return null;',
    'const blocked = account.state === "closed" || !account.allowed; if (blocked) return null;',
    'const { state: status } = account; const closed = status === "closed"; if (closed) return null;',
    "const allow = account.allowed; if (!allow) return null;",
    "const other = account; const { allowed: allow } = other; if (!allow) return null;",
  ])("keeps the original row predicate in a single stage for %s", (guard) => {
    const { report, code } = transformSingleTripFused(source(row + guard));
    expect(report[0]).toMatchObject({ status: "fused", estimatedRoundTrips: 1 });
    if (guard.includes('"closed"')) {
      expect(code).toContain(".compare(");
    }
  });

  it.each([
    "if (result.rowCount < 1) return null;",
    "if (1 > result.rowCount) return null;",
    "if (!(0 < result.rows.length)) return null;",
    "const empty = 0 >= result.rows.length; if (empty) return null;",
    "const { rowCount: n } = result; if (!n) return null;",
    "if (!(result.rowCount >= 1)) return null;",
    "if (result.rows.length === 0) return null;",
    "const rows = result.rows; if (rows.length === 0) return null;",
    "const { rows } = result; const { length } = rows; if (length === 0) return null;",
    "const { rows: { length: count } } = result; if (count < 1) return null;",
    "const { rowCount: count } = result; if (count === 0) return null;",
  ])("lowers a proven emptiness check to SQL for %s", (guard) => {
    const { report, code } = transformSingleTripFused(source(guard));
    expect(report[0]).toMatchObject({ status: "fused", estimatedRoundTrips: 1 });
    expect(code).toContain(".exists(");
  });

  it.each([
    "if (result.rowCount < 2) return null;",
    "const total = result.rows.length + 1; if (total < 2) return null;",
    row +
      "const blocked = await /* @singletrip-replayable */ denied(account); if (blocked) return null;",
    "const rows = result.rows; const { length } = rows; if (length < 2) return null;",
    "const { rows: { length: count } } = result; if (count > 1) return null;",
    row +
      "const alias = account; const state = alias.state; const blocked = /* @singletrip-replayable */ denied(state); if (blocked) return null;",
    row +
      "const state = account.state; if (/* @singletrip-replayable */ denied(state)) return null;",
    row +
      'let blocked = false; blocked = account.state === "closed"; if (blocked) return null;',
  ])("requires real rows for %s", (guard) => {
    const [rejected] = analyzeSingleTripFusion(source(guard));
    expect(rejected?.status).toBe("rejected");
    expect(rejected?.reason).toMatch(/before a mutation|maxStages/u);
    const { report } = transformSingleTripFused(source(guard, 2));
    expect(report[0]).toMatchObject({ status: "fused", estimatedRoundTrips: 2 });
  });

  it("keeps effects outside replay even with a second stage available", () => {
    const unsafe = row + "const logged = logDecision(account); if (logged) return null;";
    expect(() => transformSingleTripFused(source(unsafe, 2))).toThrow(/logDecision/u);
  });

  it("tracks result types through a delegated tuple of reads", () => {
    const code = [
      "class Repo {",
      "  constructor(readonly session: PgSingleTripSession) {}",
      '  list() { return Promise.all([this.session.db.query("SELECT 1"), this.session.db.query("SELECT 2")]); }',
      "  read() { return this.list(); }",
      "}",
      source(
        "const [first, second] = await repo.read(); if (!first.rowCount || second.rows.length < 1) return null;",
      ).replace("id: string", "id: string, repo: Repo"),
    ].join("\n");
    const result = transformSingleTripFused(code);
    expect(result.code).toContain(".exists(first.rows)");
    expect(result.code).toContain(".exists(second.rows)");
    expect(result.report[0]?.estimatedRoundTrips).toBe(1);
  });

  it("requires a stage for an anonymous count with no retained source rows", () => {
    const code = source("if (count < 1) return null;").replace(
      "const result =",
      "const { rowCount: count } =",
    );
    expect(() => transformSingleTripFused(code)).toThrow(/before a mutation/u);
  });
});

describe("Repository lookups with symbolic arguments", () => {
  function workflow(base: string, field = "", moduleName = "singletrip") {
    return [
      'import { CoalescingRepository as Base } from "' + moduleName + '";',
      "class Directory extends " + base + " {",
      field,
      '  async find(id: string) { const result = await this.session.db.query("SELECT active FROM organizations WHERE id=$1", [id]); return result.rows[0]; }',
      "}",
      source(
        "const org = await repo.find(result.rows[0].org_id); if (!org || !org.active) return null;",
      ).replace("id: string", "id: string, repo: Directory"),
    ].join("\n");
  }

  it("uses the inherited session for a dependent query without granting the class replay permission", () => {
    const { code, report } = transformSingleTripFused(
      workflow("Base<Row, string, PgSingleTripSession>"),
    );
    expect(code).toContain(".isTrue(org.active)");
    expect(report).toMatchObject([
      { targetName: "Directory.find", status: "skipped" },
      { targetName: "grant", status: "fused", estimatedRoundTrips: 1 },
    ]);
  });

  it.each([
    ["Base<Row, string>", "", "singletrip"],
    ["Base<Row, string, Unknown>", "", "singletrip"],
    ["Base<Row, string, PgSingleTripSession>", "", "other"],
    [
      "Base<Row, string, PgSingleTripSession>",
      "get session() { return effect(); }",
      "singletrip",
    ],
    [
      "Base<Row, string, PgSingleTripSession>",
      "readonly session: Unknown;",
      "singletrip",
    ],
  ])("rejects unverified session access via %s %s from %s", (base, field, origin) => {
    expect(() => transformSingleTripFused(workflow(base, field, origin))).toThrow(
      /find|getter/u,
    );
  });
});
