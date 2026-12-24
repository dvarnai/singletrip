import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

const imports =
  'import { replayable, barrier, fused, CoalescingRepository } from "singletrip";';
const contracts =
  imports +
  `
  @replayable class Store extends CoalescingRepository {
    @replayable() async read(id) { return work(id); }
    @replayable({writes:true}) async apply(id) { return work(id); }
    @barrier() async send(row) { await publish(row); }
    @replayable label(id) { return format(id); }
    unknown(id) { return work(id); }
  }
`;

function compile(
  body: string,
  before = contracts,
  params = "s:Store",
  stages = 1,
  fileName = "flow.ts",
) {
  return transformSingleTripFused(
    [
      before,
      "async function run(" + params + ") {",
      '"use singletrip: maxStages=' + String(stages) + '";',
      body,
      "}",
    ].join("\n"),
    { fileName },
  ).code;
}

describe("Declaration-based replay contracts", () => {
  it.each([
    "return s.read(id);",
    "const alias = s; return alias.read(id);",
    "return s.findById(id);",
    "const repo = new Store(session); return repo.findByIds(ids);",
    "return s.read(s.label(id));",
    "return Promise.all([s.read(id), s.findById(id)]);",
  ])("recognizes %s", (body) => {
    expect(compile(body)).toContain("hasWrites: false");
  });

  it.each([
    "return s.apply(id);",
    "return /* @singletrip-replayable */ s.apply(id);",
    "return Promise.all([s.apply(id),s.apply(other)]);",
  ])("keeps write classification for %s", (body) => {
    expect(compile(body)).toContain("hasWrites: true");
  });

  it("requires a fresh audit when a repository overrides the lookup used by findByIds", () => {
    const store =
      imports +
      " @replayable class Store extends CoalescingRepository {findById(id){ return notify(id); }}";
    expect(() => compile("return s.findByIds(keys);", store)).toThrow(/findByIds/u);
    expect(() => compile("return s.findById(id);", store)).toThrow(/findById/u);
  });

  it("preserves guard, snapshot and barrier rules", () => {
    const read = "const row=await s.read(id);";
    const write = "await s.apply(id);";
    expect(compile(read + "if(!row) throw new Error();" + write)).toContain(
      "__st.registerGuard",
    );
    expect(() => compile(read + "if(!s.label(row)) throw new Error();" + write)).toThrow(
      /non-SQL/u,
    );
    expect(() => compile(write + read)).toThrow(/read after mutation/u);
    expect(() => compile("await s.send(id);" + write)).toThrow(/external barrier/u);
    expect(compile(write + read, contracts, "s:Store", 2)).toContain("fused:stage-2");
    expect(compile(read + "await s.send(row);")).toContain("__stAssertStandalone");
  });

  it("leaves explicit helpers out of class-wide fusion", () => {
    const code = transformSingleTripFused(
      imports +
        `
      @fused class Service {
        @replayable async read() { return opaqueLookup(); }
        @barrier async send(row) { await external(row); }
        async run() { const row=await this.read(); await this.send(row); }
      }`,
    ).code;
    expect(code.match(/__stExecFuse\(/gu)).toHaveLength(1);
    expect(code).toContain("__stAssertStandalone(");
    expect(code).toContain("await external(row);");
  });

  it("handles private fields, same-class calls, static helpers and renamed imports", () => {
    const code = transformSingleTripFused(`
      import {replayable as safe, fused as fuse} from "singletrip";
      import * as st from "singletrip";
      class Store { @safe({writes:true}) apply(id) {return work(id);} }
      class Service {
        #repo: Store;
        @st.replayable static id(v) { return normalize(v); }
        @st.barrier send(v) { audit(v); }
        @fuse async run(v) { const result=await this.#repo.apply(Service.id(v)); this.send(result); }
      }`).code;
    expect(code).toContain("hasWrites: true");
    expect(code).toContain("__stAssertStandalone(");
  });

  it("resolves TypeScript source via a named re-export and rechecks edits", () => {
    const dir = mkdtempSync(join(tmpdir(), "singletrip-contracts-"));
    try {
      const file = join(dir, "repo.ts");
      writeFileSync(
        join(dir, "exports.ts"),
        'export { Store as Directory } from "./repo.js";',
      );
      const run = () =>
        compile(
          "return s.apply(id);",
          'import type {Directory} from "./exports.ts"; type Injected=Directory;',
          "s:Injected",
          1,
          pathToFileURL(join(dir, "service.ts")).href,
        );
      writeFileSync(file, contracts.replace("class Store", "export class Store"));
      expect(run()).toContain("hasWrites: true");
      writeFileSync(file, "export class Store { apply(id) { return notify(id); } }");
      expect(run).toThrow(UnfusableBarrierError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    "return s.unknown(id);",
    "return s.read(send());",
    "const s2 = other as Store; return s2.read(id);",
    "let store = s; return store.apply(id);",
    "return Promise.all([s.read(id),s.apply(id)]);",
    "s.apply(id);",
    "return s.read(s.apply(id));",
    "return flag ? s.apply(id) : null;",
    "if (flag) await s.send(id);",
    "return Promise.all([s.send(id)]);",
    "await s.read(/* @singletrip-replayable */ s.send(id));",
    "await s.send(s.apply(id));",
    "await s.send(await s.read(id));",
    "await s.send(notify(id));",
    "await s.send(await s.findById(id));",
    "await /* @singletrip-barrier */ s.apply(id);",
  ])("refuses ambiguous or nested effects in %s", (body) => {
    expect(() => compile(body)).toThrow(UnfusableBarrierError);
  });

  it.each([
    "@replayable({writes:flag})",
    "@replayable(options)",
    "@replayable({writes:true,...args})",
    '@replayable({writes:"true"})',
    "@replayable @barrier",
    "@barrier(1)",
    "@barrier @fused",
  ])("rejects invalid method contracts %s", (marker) => {
    expect(() =>
      compile(
        "return s.invoke();",
        imports + "class Store { " + marker + " async invoke(){ return effect(); } }",
      ),
    ).toThrow(UnfusableBarrierError);
  });

  it.each([
    'import {replayable} from "other";',
    'import type {replayable} from "singletrip";',
    'import {other as replayable} from "singletrip";',
    "function replayable(){}",
    "",
  ])("does not grant authority based on decorator spelling %s", (preamble) => {
    expect(() =>
      compile(
        "return s.read();",
        preamble + " class Store { @replayable read(){return effect();} }",
      ),
    ).toThrow(/read/u);
  });

  it("preserves the comment escape hatches for unresolved code", () => {
    const result = compile(
      "const row=await /* @singletrip-replayable */ s.read(id); await /* @singletrip-replayable write */ s.apply(row); /* @singletrip-barrier */ await s.send(row);",
      "",
      "s:External",
    );
    expect(result).toContain("hasWrites: true");
    expect(result).toContain("__stAssertStandalone");
  });
});

describe("Transparent session query methods", () => {
  const header =
    'import type { PgSingleTripSession } from "singletrip/pg"; import { createPgSession } from "singletrip/pg";';
  const query = 'this.session.db.query("SELECT 1", [id])';
  function wrapper(
    code: string,
    body = "return s.fetch(id);",
    arg = "id",
    type = "PgSingleTripSession",
  ) {
    return compile(
      body,
      header +
        " class Store { constructor(private readonly session:" +
        type +
        "){} async fetch(" +
        arg +
        "){" +
        code +
        "} }",
    );
  }

  it("keeps a visible write classified as a mutation even with a plain replay marker", () => {
    const source =
      imports +
      header +
      ' class Store { constructor(private readonly session: PgSingleTripSession){} @replayable apply(){return this.session.db.query("UPDATE stock SET v=1");} }';
    expect(compile("return s.apply();", source)).toContain("hasWrites: true");
    expect(() =>
      compile("await s.apply(); return /* @singletrip-replayable */ lookup();", source),
    ).toThrow(/read after mutation/u);
  });

  it("infers direct reads and writes independently of the method name", () => {
    expect(wrapper("return await " + query)).toContain("hasWrites: false");
    const write =
      'return this.session.db.query("/* trace */ UPDATE t SET v=1 RETURNING v");';
    expect(wrapper(write)).toContain("hasWrites: true");
    expect(() =>
      wrapper(write, "await s.fetch(id); return /* @singletrip-replayable */ lookup();"),
    ).toThrow(/read after mutation/u);
    expect(() =>
      wrapper(write, "await /* @singletrip-barrier */ notify(); return s.fetch(id);"),
    ).toThrow(/external barrier/u);
  });

  it.each([
    "log(id); return " + query,
    "if(flag) notify(); return " + query,
    "return this.session.db.query('SELECT 1',[notify()]);",
    "return this.session.db.query('SELECT 1',[id++]);",
    "return this.session.db.query('SELECT 1',[...source]);",
    "return this.session.db.query('SELECT 1',[() => notify()]);",
    "return this.session.db.query('SELECT 1').then(send);",
    "return createPgSession({client:connect()}).db.query('SELECT 1');",
    "return other.query('SELECT 1');",
    "return this.session.db.query('SELECT 1', [new Widget()]);",
  ])("requires a declaration for %s", (body) => {
    expect(() => wrapper(body)).toThrow(/fetch/u);
  });

  it("refuses parameter side effects and unbound drivers", () => {
    expect(() => wrapper("return " + query, undefined, "id=post()")).toThrow();
    expect(() =>
      wrapper(
        "return this.session.query('SELECT 1');",
        undefined,
        "id",
        'import("singletrip/pg").PgPoolLike',
      ),
    ).toThrow();
    expect(() =>
      wrapper(
        "return this.session.query('SELECT 1');",
        undefined,
        "id",
        'import("pg").Client',
      ),
    ).toThrow();
  });
});
