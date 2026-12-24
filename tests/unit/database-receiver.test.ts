import { describe, expect, it } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

function compile(parameter: string, body: string, preamble = "") {
  const source = [
    preamble,
    "async function run(" + parameter + ") {",
    '  "use singletrip";',
    "  " + body,
    "}",
  ].join("\n");
  return transformSingleTripFused(source, { fileName: "receiver.ts" }).code;
}

const pg = 'import type { PgSingleTripSession as Request } from "singletrip/pg";';
const drizzle = 'import type { DrizzlePgSession as Request } from "singletrip/drizzle";';
const kysely = 'import type { Kysely as Database } from "kysely";';

describe("Typed receivers in captured plans", () => {
  it.each([
    ["db", "await db.select();"],
    ["client: unknown", "await client.query('SELECT 1');"],
    ["pool: import('pg').Pool", "await pool.query('SELECT 1');"],
    ["pgClient: import('pg').Client", "await pgClient.query('SELECT 1');"],
    ["session: unknown", "await session.db.query.users.findFirst();"],
    ["session: unknown", "await session.mutate(plan);"],
    ["session", "await session.readWithGuards({}, fn);"],
    ["userRepo: UserRepository", "await userRepo.findById(1);"],
    ["repository", "await repository.findByIds(keys);"],
    ["kysely: Kysely<DB>", "await kysely.selectFrom('items').execute();"],
    ["client: import('unrelated').SingleTripPgClient", "await client.query('SELECT 1');"],
    ["db: { update: () => void }", "await db.update();"],
    ["session: Request | Other", "await session.db.query('SELECT 1');"],
    ["session: Request & Other", "await session.db.query('SELECT 1');"],
    ["session: Request", "await session.db.update(table);"],
    ["session: Request", "const db = other.db; await db.query('SELECT 1');"],
    ["session: Request", "const db = session.db; await other.db.query('SELECT 1');"],
    [
      "session: Request",
      "const db = other as Request['db']; await db.query('SELECT 1');",
    ],
    ["session: Request", "await (other as Request).db.query('SELECT 1');"],
    ["session: Request", "let db = session.db; await db.query('SELECT 1');"],
    [
      "session: Request",
      "const db = flag ? session.db : other; await db.query('SELECT 1');",
    ],
  ])("rejects ambiguous %s with %s", (parameter, body) => {
    expect(() => compile(parameter, body, pg)).toThrow(UnfusableBarrierError);
  });

  it.each([
    'import type { PgSingleTripSession as Request } from "./fake";',
    'import type { Other as Request } from "singletrip/pg";',
    "interface Request { db: Client }",
    "type Request = Request;",
    'type Request = { db: import("pg").Client };',
  ])("does not grant authority based on the spelling in %s", (source) => {
    expect(() =>
      compile("session: Request", "await session.db.query('SELECT 1');", source),
    ).toThrow(/query/u);
  });

  it.each([
    [pg, "request: Request", "await request.db.query('SELECT 1');"],
    [pg, "{ db: transport }: Request", "return transport.query('SELECT 1');"],
    [pg, "request: Request", "const { db } = request; await db.query('SELECT 1');"],
    [
      pg,
      "request: Request",
      "const client = request.db; await client.query('SELECT 1');",
    ],
    [pg, "client: Request['db']", "return client.query('SELECT 1');"],
    [drizzle, "request: Request", "await request.db.select().from(items);"],
    [
      drizzle + "type AppSession = Request<typeof schema>;",
      "request: AppSession",
      "await request.db.query.items.findMany();",
    ],
    [
      kysely,
      "connection: Database<Schema>",
      "await connection.selectFrom('items').selectAll().execute();",
    ],
    [
      'import {createPgSession as open} from "singletrip/pg"; const request = open(options);',
      "",
      "await request.db.query('SELECT 1');",
    ],
  ])("follows trusted declarations in %s and %s", (preamble, param, body) => {
    expect(compile(param, body, preamble)).toContain("hasWrites: false");
  });

  it("rejects overridden defaults and lookalike imports", () => {
    expect(() =>
      compile(
        "session = open(options)",
        "await session.db.query('SELECT 1');",
        'import { createPgSession as open } from "singletrip/pg";',
      ),
    ).toThrow(/typed session proxy/u);
    expect(() =>
      compile("", "generateUuidV7();", 'import { generateUuidV7 } from "./audit";'),
    ).toThrow(/generateUuidV7/u);
  });

  it("trusts only the actual Kysely expression builder parameter", () => {
    const start = "await connection.updateTable('t').set(eb => { ";
    const end = " }).execute();";
    expect(() =>
      compile(
        "connection: Database<Schema>",
        start + " { const eb = notify; eb(); } return {}; " + end,
        kysely,
      ),
    ).toThrow(/eb/u);
    expect(() =>
      compile(
        "request: Request",
        "await request.db.update(table).set(eb => eb());",
        drizzle,
      ),
    ).toThrow(/eb/u);
    expect(
      compile(
        "connection: Database<Schema>",
        start + "return {n: eb('n', '+', 1)};" + end,
        kysely,
      ),
    ).toContain("hasWrites: true");
  });

  it("preserves write checks for typed aliases", () => {
    expect(() =>
      compile(
        "req: Request",
        "const connection = req.db; await connection.query('UPDATE t SET v=0'); await connection.query('SELECT 1');",
        pg,
      ),
    ).toThrow(/read after mutation/u);
  });

  it("requires a replay decision for a custom repository", () => {
    expect(
      compile("repo", "return await /* @singletrip-replayable */ repo.findById(1);"),
    ).toContain("__stExecFuse(");
  });
});
