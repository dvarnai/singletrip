import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

let dir: string;

function save(file: string, text: string) {
  writeFileSync(join(dir, file), text);
}

function transform(source: string) {
  return transformSingleTripFused(source, {
    fileName: pathToFileURL(join(dir, "app", "service.mts")).href,
  }).code;
}

function compile(imports: string, params: string, body: string) {
  return transform(`${imports}
    async function run(${params}) {
      "use singletrip";
      ${body}
    }`);
}

const app = 'import type { Ports } from "@app/ports";';
const store = `
  import { replayable } from "singletrip";
  @replayable export default class Stock {
    @replayable read() { return lookup(); }
    @replayable({writes: true}) apply() { return applyChange(); }
    @replayable static lookup() { return lookup(); }
  }
  throw new Error("Compiler evaluated a dependency");
`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "singletrip source #"));
  mkdirSync(join(dir, "app"));
  mkdirSync(join(dir, "domain"));
  save("app/tsconfig.json", '{"extends":"../base.json"}');
  save(
    "base.json",
    '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["domain/*"]}}}',
  );
  save("domain/store.ts", store);
  save("domain/index.ts", 'export {default as Stock} from "./store.js";');
  save(
    "domain/ports.ts",
    `
    import type Stock from "./store.js";
    import type * as pg from "singletrip/pg";
    export type Bundle = { readonly repo: Stock; readonly session: pg.PgSingleTripSession };
    export interface Ports { readonly services: Bundle }
  `,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("Project source resolution", () => {
  it("does not consume declaration files or package source as project code", () => {
    mkdirSync(join(dir, "node_modules"));
    save("node_modules/shadow.ts", store);
    save("domain/declared.d.ts", 'export {default} from "./store";');
    const read = vi.spyOn(ts.sys, "readFile");
    for (const specifier of ["../node_modules/shadow", "@app/declared"]) {
      const preamble = 'import type X from "' + specifier + '";';
      expect(() => compile(preamble, "x:X", "return x.apply();")).toThrow(
        UnfusableBarrierError,
      );
    }
    save(
      "base.json",
      '{"compilerOptions":{"paths":{"singletrip":["./node_modules/shadow.ts"]}}}',
    );
    const run = () =>
      compile('import {generateUuidV7} from "singletrip";', "", "generateUuidV7();");
    expect(run).toThrow(UnfusableBarrierError);
    expect(read.mock.calls.map(([path]) => path)).not.toContainEqual(
      expect.stringMatching(/node_modules|declared\.d\.ts/u),
    );
  });

  it.each([
    ['import Repo from "@app/store";', "return new Repo().apply();"],
    ['import * as api from "domain";', "return new api.Stock().apply();"],
    ['import {default as Repo} from "@app/store";', "return new Repo().apply();"],
  ])("resolves %s through inherited compiler options", (imports, body) => {
    expect(compile(imports, "", body)).toContain("hasWrites: true");
  });

  it("follows namespace re-exports and default assignments without loading a project", () => {
    save("domain/entry.ts", 'import Stock from "./store.js"; export default Stock;');
    save("domain/api.ts", 'export * as stores from "./entry.js";');
    const scan = vi.spyOn(ts.sys, "readDirectory");
    const read = vi.spyOn(ts.sys, "readFile");
    const imports = 'import * as api from "@app/api";';
    expect(compile(imports, "", "return api.stores.default.lookup();")).toContain(
      "hasWrites: false",
    );
    expect(compile(imports, "s:api.stores.default", "return s.apply();")).toContain(
      "hasWrites: true",
    );
    expect(scan).not.toHaveBeenCalled();
    expect(read.mock.calls.map(([path]) => path)).not.toContainEqual(
      expect.stringContaining("node_modules"),
    );
  });

  it("rechecks alias targets without a baseUrl after editing the config", () => {
    const run = () =>
      compile('import Repo from "@store";', "s:Repo", "return s.apply();");
    save("base.json", '{"compilerOptions":{"paths":{"@store":["./domain/store.ts"]}}}');
    expect(run()).toContain("hasWrites: true");
    save("domain/other.ts", "export default class Store { apply(){ return email(); } }");
    save("base.json", '{"compilerOptions":{"paths":{"@store":["./domain/other.ts"]}}}');
    expect(run).toThrow(UnfusableBarrierError);
  });

  it("resolves cyclic star exports and refuses distinct conflicting bindings", () => {
    const run = () =>
      compile('import type {Stock} from "@app/a";', "s:Stock", "return s.apply();");
    save("domain/a.ts", 'export * from "./b"; export * from "./index";');
    save("domain/b.ts", 'export * from "./a"; export * from "./index";');
    expect(run()).toContain("hasWrites: true");
    save(
      "domain/b.ts",
      'export * from "./a"; export class Stock { apply(){ return email(); } }',
    );
    expect(run).toThrow(UnfusableBarrierError);
    save("domain/a.ts", 'export * from "./b"; export {Stock} from "./index";');
    expect(run()).toContain("hasWrites: true");
    save("domain/a.ts", 'export * from "./b";');
    save("domain/b.ts", 'export * from "./a";');
    expect(run).toThrow(UnfusableBarrierError);
  });

  it("recognizes decorators, base classes and session factories through namespaces", () => {
    save(
      "domain/contracts.ts",
      'export * as st from "singletrip"; export * as pg from "singletrip/pg";',
    );
    const imports = `
      import {st, pg} from "@app/contracts";
      @st.replayable class Stock extends st.CoalescingRepository {}
      const request = pg.createPgSession(options);`;
    const body =
      "await new Stock(request).findById(id); return request.db.query('UPDATE t SET v=2');";
    expect(compile(imports, "", body)).toContain("hasWrites: true");
  });

  it("does not grant runtime authority to erased exports or star-forwarded defaults", () => {
    save(
      "domain/api.ts",
      'export type { default as Stock } from "./store"; export * from "./store";',
    );
    const imports = 'import Repo, {Stock} from "@app/api";';
    expect(compile(imports, "s:Stock", "return s.apply();")).toContain("hasWrites: true");
    expect(() => compile(imports, "", "return new Stock().apply();")).toThrow(
      UnfusableBarrierError,
    );
    expect(() => compile(imports, "", "return new Repo().apply();")).toThrow(
      UnfusableBarrierError,
    );
  });

  it("uses the original exports for memoized identities and SQL operators", () => {
    save(
      "domain/api.ts",
      `
      import {generateUuidV7 as newId} from "singletrip";
      export { newId };
      export { eq as equals } from "drizzle-orm";
    `,
    );
    const imports = 'import * as tools from "@app/api";';
    const params = 's: import("singletrip/drizzle").DrizzlePgSession';
    const body =
      "const id = tools.newId(); return s.db.select().from(items).where(tools.equals(col,id));";
    expect(compile(imports, params, body)).toContain(
      '__st.memo("m0", () => tools.newId())',
    );
  });

  it.each([
    ['import {generateUuidV7} from "singletrip";', "", "generateUuidV7();"],
    [
      'import {replayable} from "singletrip"; class X { @replayable run(){return effect();} }',
      "x:X",
      "return x.run();",
    ],
    [
      "",
      's: import("singletrip/pg").PgSingleTripSession',
      "return s.db.query('SELECT 1');",
    ],
    [
      'import {eq} from "drizzle-orm";',
      's: import("singletrip/drizzle").DrizzlePgSession',
      "return s.db.select().from(items).where(eq(col,1));",
    ],
  ])(
    "rejects project aliases shadowing package exports in %s %s",
    (imports, params, body) => {
      save(
        "base.json",
        JSON.stringify({
          compilerOptions: {
            paths: {
              singletrip: ["./domain/fake.ts"],
              "singletrip/pg": ["./domain/fake.ts"],
              "drizzle-orm": ["./domain/fake.ts"],
            },
          },
        }),
      );
      save(
        "domain/fake.ts",
        `
      export function generateUuidV7(){ return email(); }
      export function replayable(){ return email(); }
      export function eq(){ return email(); }
      export interface PgSingleTripSession { db: unknown }
    `,
      );
      expect(() => compile(imports, params, body)).toThrow(UnfusableBarrierError);
    },
  );
});

describe("Injected dependencies", () => {
  it("resolves injected class fields but refuses accessors and asserted initializers", () => {
    const service = (field: string) =>
      transform(`${app}
      class Service {
        ${field}
        async run() {
          "use singletrip";
          return this.ports.services.repo.apply();
        }
      }`);
    expect(service("private readonly ports!: Ports;")).toContain("hasWrites: true");
    expect(() => service("get ports(): Ports { return effect(); }")).toThrow(
      UnfusableBarrierError,
    );
    expect(() => service("accessor ports: Ports;")).toThrow(UnfusableBarrierError);
    expect(() => service("ports = other as Ports;")).toThrow(UnfusableBarrierError);
  });

  it("follows a constructor property through an interface and object alias", () => {
    const service = `${app}
      class Service {
        constructor(private readonly ports: Ports) {}
        async run() {
          "use singletrip";
          await this.ports.services.session.db.query("SELECT 1");
          return this.ports.services.repo.apply();
        }
      }`;
    expect(transform(service)).toContain("hasWrites: true");
  });

  it.each([
    ["{services:{repo:store,session:{db}}}:Ports", ""],
    ["ports:Ports", "const {services:{repo:store,session:{db}}} = ports;"],
    ["p:Ports['services']", "const {repo:store,session:{db}} = p;"],
    ["p:import('@app/ports').Bundle", "const {repo:store,session:{db}} = p;"],
  ])("handles nested destructuring of %s", (params, binding) => {
    expect(
      compile(app, params, binding + "await db.query('SELECT 1'); return store.apply();"),
    ).toContain("hasWrites: true");
  });

  it.each([
    ["p:Ports", "return (other as Ports).services.repo.apply();"],
    ["p:Ports", "const {services = fallback} = p; return services.repo.apply();"],
    ["p:Ports", "let {services} = p; return services.repo.apply();"],
    ["p:Ports", "const {...copy} = p; return copy.services.repo.apply();"],
    ["p:Ports", "{const p = other; return p.services.repo.apply();}"],
    ["p:Ports", "return (other as Ports).services.session.db.query('SELECT 1');"],
    ["p:Ports | Other", "return p.services.repo.apply();"],
    ["p:Accessor", "return p.services.repo.apply();"],
    ["p:Getter", "return p.services.session.db.query('SELECT 1');"],
  ])("rejects unresolved or effectful paths in %s with %s", (params, body) => {
    const declarations =
      app +
      `
      interface Accessor { get services(): Ports["services"]; }
      class Getter { get services(): Ports["services"] { return notify(); } }`;
    expect(() => compile(declarations, params, body)).toThrow(UnfusableBarrierError);
  });
});
