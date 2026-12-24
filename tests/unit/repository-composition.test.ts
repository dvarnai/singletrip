import { analyzeSingleTripFusion, transformSingleTripFused } from "singletrip/compiler";
import { describe, expect, it } from "vitest";

const head = `
  import type { PgSingleTripSession } from "singletrip/pg";
  import type { DrizzlePgSession } from "singletrip/drizzle";
  import type { Kysely } from "kysely";
  import type { NodePgDatabase } from "drizzle-orm/node-postgres";
  import { sql as statement } from "drizzle-orm";
  import { barrier } from "singletrip";
`;
const read = 'this.session.db.query("SELECT $1::text AS id", [id])';
const write =
  'this.session.db.query("UPDATE stock SET n=0 WHERE id=$1 RETURNING n", [id])';
const nextRead = 'return session.db.query("SELECT 1");';

function workflow(body: string, before = "") {
  return (
    head +
    before +
    `
    async function run(session: PgSingleTripSession, store: Store, db: NodePgDatabase, id: string) {
      "use singletrip";
      ${body}
    }
  `
  );
}

function compile(code: string) {
  return transformSingleTripFused(code, { fileName: "composition.ts" }).code;
}

function repo(body: string, caller = "return store.run(id);", extra = "") {
  return workflow(
    caller,
    `
    class Base {
      constructor(private readonly session: PgSingleTripSession) {}
      async lookup(id: string) { return ${read}; }
      async change(id: string) { return ${write}; }
    }
    class Store {
      constructor(private readonly session: PgSingleTripSession, private readonly base: Base, private readonly db: Kysely<Inventory>) {}
      async raw(id: string) { return this.base.lookup(id); }
      async load(id: string) { const result = await this.raw(id); return result.rows[0]; }
      async run(id: string) { ${body} }
      ${extra}
    }
  `,
  );
}

describe("visible repository delegation", () => {
  it.each([
    "return this.raw(id);",
    "const row = await this.load(id); return row?.id;",
    "const store = this.base; return await store.lookup(id);",
    "const [a,b] = await Promise.all([this.raw(id), this.base.lookup(id)]); return { a:a.rows, b:b.rows };",
    `const [{rows:[row]},other] = await Promise.all([${read}, this.load(id)]); return { row, other };`,
    "const both = await Promise.all([this.raw(id), this.load(id)]); return both[0].rows;",
    "return Promise.all([this.raw(id), this.load(id)]);",
  ])("recognizes %s", (source) => {
    expect(compile(repo(source))).toContain("hasWrites: false");
  });

  it("propagates a delegated write through a result projection", () => {
    const body = "const result = await this.base.change(id); return result.rows[0];";
    expect(compile(repo(body))).toContain("hasWrites: true");
    expect(() => compile(repo(body, "await store.run(id); " + nextRead))).toThrow(
      /read after mutation/u,
    );
  });

  it.each([
    "return this.run(id);",
    "return this.bridge(id);",
    "return this.forward(id);",
    "return this.hidden(id);",
    "return this.alert(id);",
    "return this.raw(effect(id));",
    "return this.raw?.(id);",
    "return new Base(connect()).lookup(id);",
    "return Promise.all([this.base.change(id)]);",
    "return Promise.all([this.raw(id), this.base.change(id)]);",
    "return Promise.all([this.raw(id), post(id)]);",
    "return Promise.all([...jobs]);",
    "return Promise.all([this.raw(id)], notify);",
    "const Promise = remote; return Promise.all([this.raw(id)]);",
    "const [a,b=notify()] = await Promise.all([this.raw(id)]); return a;",
    "const a = await this.raw(id); return this.base.change(id);",
  ])("does not grant a contract for %s", (source) => {
    const code = repo(
      source,
      undefined,
      `
      async bridge(id) { return this.run(id); }
      async forward(id) { return this.session.db.query("SELECT 1", afterQuery); }
      async hidden(id) { log(id); return this.raw(id); }
      @barrier async alert(id) { return this.raw(id); }
    `,
    );
    const report = analyzeSingleTripFusion(code, { fileName: "unsafe.ts" });
    expect(
      report.find((x) => x.targetName === "run" && x.status === "rejected"),
    ).toBeDefined();
  });
});

describe("SQL text and query configuration", () => {
  it.each([
    'const text="SELECT 1"; const alias=text; const cfg={text: alias}; const options=cfg;',
    'const text="SELECT 1"; const options={text,values:[]} as const;',
    'const text="SELECT 1"; const options=text;',
  ])("recognizes local constants in workflow and repository with %s", (init) => {
    const query = init + "const r=await session.db.query(options); " + nextRead;
    expect(compile(workflow(query))).toContain("hasWrites: false");
    expect(compile(repo(init + "return this.session.db.query(options);"))).toContain(
      "hasWrites: false",
    );
  });

  it.each([
    'const text="DELETE FROM items"; const options={text};',
    'let options="SELECT 1";',
    'const options={text:"SELECT 1", ...unknown};',
    'const options={text:"SELECT 1", text:"DELETE FROM items"};',
    'const options={text:"SELECT 1", [key]:value};',
    'const options={text:"SELECT 1"}; const alias=options; alias.text="DELETE FROM items";',
    'const options={text:"SELECT 1"}; change(options);',
    'const options={text:"SELECT 1"}; const escaped={ options };',
  ])("cannot authorize mutable or unknown text as a read under %s", (scope) => {
    const code = workflow("await session.db.query(options); " + nextRead, scope);
    expect(() => compile(code)).toThrow(/read after mutation/u);
  });
});

describe("driver and builder overloads", () => {
  it.each([
    'session.db.query("SELECT 1", side)',
    'session.db.query("SELECT 1", [], side)',
    'session.db.query("SELECT 1", () => 1)',
    'session.db.query("SELECT 1", unresolved)',
    'session.db.query("SELECT 1", ...args)',
    "db.select().from(items).where(side)",
    "db.query.items.findMany({where:side})",
    "db.query.items.findFirst(options)",
    'builder.selectFrom("items").where("id","=",side).execute()',
    'builder.insertInto("items").values({id:side}).execute()',
    'builder.updateTable("items").set({id:side}).execute()',
    'builder.selectFrom("items").select(side).execute()',
  ])("rejects hidden callback use through %s", (call) => {
    const prelude = `const side=(arg)=>{ count++; return arg; };
      const options={where:side}; declare const builder:Kysely<Inventory>;`;
    expect(() => compile(workflow("return " + call + ";", prelude))).toThrow();
  });

  it.each([
    "readonly unknown[]",
    "ReadonlyArray<string>",
    "[string]",
    "Array<number>",
    "Args",
  ])("allows driver parameter arrays of type %s", (type) => {
    const source =
      head +
      `
      type Args = readonly unknown[];
      class Store {
        constructor(private readonly request: PgSingleTripSession){}
        find(params:${type}) { return this.request.db.query("SELECT $1::text", params); }
      }
      async function run(session:PgSingleTripSession, store:Store, args:${type}){
        "use singletrip";
        const values = args;
        const direct = await session.db.query("SELECT $1::text", values);
        const delegated = await store.find(args);
        return {direct,delegated};
      }`;
    expect(compile(source)).toContain("hasWrites: false");
  });

  it("reports the rejected statement in a delegated method", () => {
    const source = repo(
      "return this.hidden(id);",
      undefined,
      "async hidden(id){ log(id); return this.raw(id); }",
    );
    const report = analyzeSingleTripFusion(source, { fileName: "diagnostics.ts" });
    expect(report.find((item) => item.status === "rejected")?.reason).toMatch(
      /Cannot infer hidden at diagnostics.ts:\d+/u,
    );
  });
});

describe("typed query builders", () => {
  it("recognizes simple terminal builder reads and writes", () => {
    expect(
      compile(
        repo(
          'return this.db.selectFrom("stock").select(["id","n"]).where("id","=",id).executeTakeFirst();',
        ),
      ),
    ).toContain("hasWrites: false");
    expect(
      compile(
        repo(
          'return this.db.updateTable("stock").set({n:1}).where("id","=",id).returning("id").execute();',
        ),
      ),
    ).toContain("hasWrites: true");
  });

  it.each([
    'return this.db.selectFrom("stock").selectAll();',
    'return this.db.selectFrom("stock").where(cb).execute();',
    'return this.db.selectFrom("stock").select(cb).execute();',
    'return this.db.selectFrom("stock").selectAll().executeTakeFirstOrThrow(callback);',
    'return this.db.updateTable("stock").set(cb).execute();',
    'return this.db.selectFrom("stock").where((eb) => effect(eb)).execute();',
    'return other.selectFrom("stock").selectAll().execute();',
  ])("declines unverifiable builder operations under %s", (body) => {
    expect(() => compile(repo(body))).toThrow(/run/u);
  });

  it("recognizes static tagged SQL only on trusted typed clients", () => {
    const code = compile(workflow("return db.execute(statement`SELECT 1 AS n`);"));
    expect(code).toContain("hasWrites: false");
    expect(code).toContain("requireBound(db)");
    expect(
      compile(workflow("return db.execute(statement`UPDATE items SET n=1`);")),
    ).toContain("hasWrites: true");
  });

  it.each([
    "other.execute(statement`SELECT 1`)",
    "db.execute(unknown`SELECT 1`)",
    "db.execute(statement.raw('SELECT 1'))",
    "db.execute(statement`SELECT ${fragment}`)",
    "db.execute(statement`BEGIN`)",
    "db.execute(statement`SELECT 1; DELETE FROM items`)",
    "db.execute('SELECT 1')",
    "db.execute(statement`SELECT 1`, callback)",
  ])("declines %s", (call) => {
    expect(() => compile(workflow("return " + call + ";"))).toThrow();
  });
});
