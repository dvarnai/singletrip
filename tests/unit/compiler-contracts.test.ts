import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

function compile(before: string, param: string, body: string, fileName = "service.ts") {
  return transformSingleTripFused(
    before + "\nasync function run(" + param + ') { "use singletrip"; ' + body + " }",
    { fileName },
  ).code;
}

const relational = 'import type { DrizzlePgSession } from "singletrip/drizzle";';
const builder = 'import type { Kysely } from "kysely";';
const sessionType = 'import type { SingleTripSession } from "singletrip";';

describe("Query contracts", () => {
  it("follows relative aliases and named re-exports, invalidates edits and stops cycles", () => {
    const dir = mkdtempSync(join(tmpdir(), "singletrip-imports-"));
    const alias = join(dir, "types.ts");
    const fileName = join(dir, "service.ts");
    const build = () =>
      compile(
        'import type { Request } from "./index.js";',
        "request: Request",
        "return request.db.query.users.findFirst();",
        fileName,
      );
    try {
      writeFileSync(
        join(dir, "index.ts"),
        'export type { AppSession as Request } from "./types.ts";',
      );
      writeFileSync(
        alias,
        relational + " export type AppSession = DrizzlePgSession<typeof schema>;",
      );
      expect(build()).toContain("hasWrites: false");
      writeFileSync(
        alias,
        'export type AppSession = import("unrelated").DrizzlePgSession;',
      );
      expect(build).toThrow(UnfusableBarrierError);
      writeFileSync(alias, 'export type { Request as AppSession } from "./index.ts";');
      expect(build).toThrow(UnfusableBarrierError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      sessionType,
      "request: SingleTripSession<import('singletrip/pg').SingleTripPgClient>",
      "return request.db.query('SELECT 1');",
    ],
    [
      sessionType,
      "request: SingleTripSession<import('drizzle-orm/node-postgres').NodePgDatabase<Schema>>",
      "return request.db.select().from(items);",
    ],
    [
      'import {openPgPoolSession} from "singletrip/pg"; const { session } = openPgPoolSession(opts);',
      "",
      "return session.db.query('SELECT 1');",
    ],
    [
      'import {openHyperdriveSession} from "singletrip/cloudflare"; const managed = openHyperdriveSession(opts);',
      "",
      "return managed.session.db.query('SELECT 1');",
    ],
    [
      'import {openDrizzlePgPoolSession} from "singletrip/drizzle"; const managed = openDrizzlePgPoolSession(opts);',
      "",
      "return managed.session.db.query.items.findMany();",
    ],
    [
      'import {withDrizzle} from "singletrip/drizzle"; import {openPgPoolSession} from "singletrip/pg"; const managed=withDrizzle(openPgPoolSession(opts));',
      "",
      "return managed.session.db.select().from(items);",
    ],
  ])("traces managed and generic origins from %s %s", (pre, param, body) => {
    expect(compile(pre, param, body)).toContain("hasWrites: false");
  });

  it("recognizes inline mutation descriptors and checks their nested arguments", () => {
    const run = (call: string) =>
      compile(
        relational,
        "s: DrizzlePgSession",
        "return s.mutate({steps:{change:" + call + "}});",
      );
    expect(
      run("s.step.update(table).set(values).where(condition).returning()"),
    ).toContain("hasWrites: true");
    expect(() => run("s.step.update(table).set(send())")).toThrow(/send/u);
    expect(() => run("other.step.update(table).set(values)")).toThrow();
    expect(() => run("s.step.raw(config)")).toThrow();
    expect(() =>
      compile(
        sessionType,
        's: SingleTripSession<import("singletrip/pg").SingleTripPgClient, Custom>',
        "return s.mutate({steps:{x:s.step.raw(config)}});",
      ),
    ).toThrow();
  });

  it("checks structural types before invoking a query", () => {
    expect(
      compile(
        "",
        'db: import("drizzle-orm/node-postgres").NodePgDatabase<Schema>',
        "return db.query.items.findMany();",
      ),
    ).toContain("__st.requireBound(db).query");
    expect(
      compile(
        "",
        'pool: import("singletrip/pg").PgPoolLike',
        "return pool.query('SELECT 1');",
      ),
    ).toContain("__st.requireBound(pool).query");
    expect(() =>
      compile(
        sessionType,
        "request: SingleTripSession",
        "return request.db.query('SELECT 1');",
      ),
    ).toThrow();
    expect(
      compile(sessionType, "request: SingleTripSession", "return request.mutate(plan);"),
    ).toContain("hasWrites: true");
  });

  it.each([
    "like",
    "ilike",
    "between",
    "exists",
    "notExists",
    "arrayContains",
    "arrayOverlaps",
    "countDistinct",
  ])("traces SQL operator import %s through an alias", (name) => {
    const pre = relational + "import { " + name + ' as operator } from "drizzle-orm";';
    expect(
      compile(
        pre,
        "s: DrizzlePgSession",
        "return s.db.select().from(table).where(operator(col, value));",
      ),
    ).toContain("hasWrites: false");
  });

  it.each([
    "(t, { and, eq: equal, ilike }) => and(equal(t.id, id), ilike(t.name, pattern))",
    "(t, ops) => ops.and(ops.eq(t.id, id), ops.like(t.name, pattern))",
  ])("accepts bound relational callbacks %s", (callback) => {
    expect(
      compile(
        relational,
        "s: DrizzlePgSession",
        "return s.db.query.items.findFirst({where:" + callback + "});",
      ),
    ).toContain("hasWrites: false");
  });

  it.each([
    "(t, { eq }) => { const send = notify; return eq(t.id,send()); }",
    "(t, { eq }) => { { const eq = notify; return eq(); } }",
    "(t, { send: eq }) => eq(t.id,id)",
    "(t, { eq = notify }) => eq(t.id,id)",
    "(t, ops) => ops.save(t)",
    "(t, ops) => notify(ops.eq(t.id,id))",
  ])("rejects unverified relational calls in %s", (callback) => {
    expect(() =>
      compile(
        relational,
        "s: DrizzlePgSession",
        "return s.db.query.items.findMany({where:" + callback + "});",
      ),
    ).toThrow(UnfusableBarrierError);
  });

  it("validates the actual expression builder and every nested call", () => {
    const query = (expr: string) =>
      compile(
        builder,
        "db: Kysely<DB>",
        "return db.selectFrom('items').where(eb => " + expr + ").selectAll().execute();",
      );
    expect(
      query("eb.or([eb('n', '=', 1), eb.and([eb(eb.ref('n'), '>', 5)])])"),
    ).toContain("hasWrites: false");
    expect(() => query("other.or([])")).toThrow();
    expect(() => query("eb.post([])")).toThrow();
    expect(() => query("eb.or([send()])")).toThrow();
    expect(() =>
      compile(
        relational + 'import { notify as eq } from "drizzle-orm";',
        "s:DrizzlePgSession",
        "return s.db.select().from(table).where(eq());",
      ),
    ).toThrow();
  });
});

describe("Constructor and repository audits", () => {
  it("admits empty Error subclasses and an explicit opt-in for constructors with code", () => {
    const body = "throw new ForbiddenError('no');";
    expect(compile("class ForbiddenError extends Error {}", "", body)).toContain(
      "__singletrip_compiled__",
    );
    expect(() =>
      compile("declare class ForbiddenError extends Error {}", "", body),
    ).toThrow();
    const definition = "class ForbiddenError extends Error { code=403; }";
    expect(() => compile(definition, "", body)).toThrow();
    expect(compile("/* @singletrip-replayable */ " + definition, "", body)).toContain(
      "__singletrip_compiled__",
    );
    expect(() =>
      compile("class Error {} class ForbiddenError extends Error {}", "", body),
    ).toThrow();
  });

  it("limits a repository audit to the inherited lookup methods", () => {
    const run = (base: string, method: string, extra = "") =>
      compile(
        'import {CoalescingRepository} from "' +
          base +
          '"; /* @singletrip-replayable */ class Repo extends CoalescingRepository { ' +
          extra +
          " }",
        "",
        "const repo = new Repo(session); return repo." + method + "(id);",
      );
    expect(run("singletrip", "findById")).toContain("hasWrites: false");
    expect(run("singletrip", "findByIds")).toContain("hasWrites: false");
    expect(() => run("unknown", "findById")).toThrow();
    expect(() => run("singletrip", "findById", "findById(){notify()}")).toThrow();
    expect(() => run("singletrip", "save")).toThrow();
  });
});
