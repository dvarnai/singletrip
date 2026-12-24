import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeSingleTripFusion,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

const sessionType = 'import type {PgSingleTripSession as Session} from "singletrip/pg";';
const stock = `
  import {replayable} from "singletrip";
  class Stock {
    @replayable({writes:true}) update() {return change();}
  }`;

function compile(decl: string, param: string, body = "return p.repo.update();") {
  const source = `${sessionType}${stock}
    ${decl}
    async function run(p:${param}) {
      "use singletrip";
      ${body}
    }`;
  return transformSingleTripFused(source).code;
}

describe("Fusion decorator provenance", () => {
  const run =
    "class Service { DECORATOR async run(s:Session) {return s.db.query('SELECT 1');} }";

  it.each([
    ['import type {fused} from "singletrip";', "@fused"],
    ['import {type fused as plan} from "singletrip";', "@plan"],
    ['import type * as st from "singletrip";', "@st.fused"],
    ['import {fused} from "./not-found";', "@fused({maxStages:1})"],
    ['import {fused as plan} from "./not-found";', "@plan"],
    ['import * as st from "./not-found";', "@st.fused"],
    ['import {fused} from "./not-found"; const plan = fused;', "@plan"],
  ])("diagnoses unavailable runtime imports in %s", (imports, decorator) => {
    const source = sessionType + imports + "\n" + run.replace("DECORATOR", decorator);
    const report = analyzeSingleTripFusion(source);
    expect(report).toMatchObject([
      {
        status: "rejected",
        targetName: "Service.run",
        line: 2,
      },
    ]);
    expect(report[0]?.reason).toMatch(/import.*fused/iu);
    expect(() => transformSingleTripFused(source)).toThrow(UnfusableBarrierError);
  });

  it.each([
    ['import {fused} from "other";', "@fused"],
    ['import * as lib from "other";', "@lib.fused"],
    ["function fused() {}", "@fused"],
    ['import {other} from "./not-found";', "@other"],
  ])("leaves unrelated decorators in %s alone", (imports, decorator) => {
    const source = sessionType + imports + run.replace("DECORATOR", decorator);
    expect(transformSingleTripFused(source).transformed).toBe(false);
  });

  it("recognizes the public source entrypoint, aliases and unbound compatibility marker", () => {
    const from = (imports: string, decorator: string) =>
      transformSingleTripFused(
        sessionType + imports + run.replace("DECORATOR", decorator),
        { fileName: import.meta.url },
      ).transformed;
    expect(from('import {fused as plan} from "../../src/index.ts";', "@plan")).toBe(true);
    expect(from('import {fused as plan} from "singletrip";', "@plan")).toBe(true);
    expect(from("", "@fused")).toBe(true);
  });

  it("diagnoses a type-only barrel and a missing project alias", () => {
    const dir = mkdtempSync(join(tmpdir(), "singletrip-exports-"));
    try {
      writeFileSync(
        join(dir, "tsconfig.json"),
        '{"compilerOptions":{"paths":{"@app/*":["./*"]}}}',
      );
      writeFileSync(
        join(dir, "entry.ts"),
        'export type {fused as plan} from "singletrip";',
      );
      const fileName = join(dir, "run.ts");
      for (const imports of [
        'import {plan} from "@app/entry";',
        'import {fused as plan} from "@app/missing";',
      ]) {
        const code = sessionType + imports + run.replace("DECORATOR", "@plan");
        expect(() => transformSingleTripFused(code, { fileName })).toThrow(
          /Import fused/u,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Typed dependency objects", () => {
  it.each([
    ["interface Base {repo: Stock} interface Ports extends Base {}", "Ports"],
    [
      "interface Base {repo:Stock} interface A extends Base {} interface B extends Base {} interface Ports extends A,B {}",
      "Ports",
    ],
    ["interface Base<T> {repo:T} interface Ports extends Base<Stock> {}", "Ports"],
    ["type Base<T> = {repo:T}; interface Ports extends Base<Stock> {}", "Ports"],
    ["interface Base<T> {repo:T} interface Child<T> extends Base<T> {}", "Child<Stock>"],
    [
      "class Base<T> { constructor(readonly repo:T){} } class Ports extends Base<Stock> {}",
      "Ports",
    ],
    ["interface Ports<T=Stock> {repo:T}", "Ports"],
    ["interface Ports<T> {repo:T}", "Readonly<Ports<Stock>>"],
    ["type Ports<T> = Readonly<{repo:T}>", "Ports<Stock>"],
    [
      "interface Extra {count:number} interface A {repo:Stock} interface Ports extends Extra, A {}",
      "Ports",
    ],
    ["interface A<T>{bundle: {repo:T}}", "A<Stock>['bundle']"],
  ])("resolves %s through %s", (decl, params) => {
    expect(compile(decl, params)).toContain("hasWrites: true");
  });

  it("keeps concrete type arguments separate for each use of a generic declaration", () => {
    const decl =
      "interface Box<T> {value:T} type Ports = {request: Box<Session>, stock:Box<Stock>};";
    const body =
      "await p['request'].value['db'].query('SELECT 1'); return p.stock['value'].update();";
    expect(compile(decl, "Ports", body)).toContain("hasWrites: true");
    const invalid =
      "await p.stock.value.update(); return p.request.value.db.query('SELECT 1');";
    expect(() => compile(decl, "Ports", invalid)).toThrow(/read after mutation/u);
  });

  it("follows inherited fields and generic arguments through namespace re-exports", () => {
    const dir = mkdtempSync(join(tmpdir(), "singletrip-ports-"));
    try {
      writeFileSync(
        join(dir, "base.ts"),
        "export interface Base<T> { readonly repo:T; }",
      );
      writeFileSync(
        join(dir, "ports.ts"),
        `
        import type * as api from "./base";
        export interface Ports<T> extends api.Base<T> { readonly db:import("singletrip/pg").PgSingleTripSession["db"]; }
      `,
      );
      const code = `${stock}
        import type {Ports} from "./ports";
        async function run({repo,db}: Readonly<Ports<Stock>>) {
          "use singletrip";
          await db.query("SELECT 1");
          return repo.update();
        }`;
      expect(
        transformSingleTripFused(code, { fileName: join(dir, "service.ts") }).code,
      ).toContain("hasWrites: true");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    "interface A {repo:Stock} interface Ports extends Missing,A {}",
    "interface A {repo:Stock} interface B {repo:Other} interface Ports extends A,B {}",
    "interface Base<T> {repo:T} interface A extends Base<Stock> {} interface B extends Base<Other> {} interface Ports extends A,B {}",
    "interface A {repo:Stock} interface B extends Ports {} interface Ports extends A,B {}",
    "interface A {repo:Stock} interface Ports extends A {get repo():Stock}",
    "class A {repo:Stock} class Ports extends A {get repo(){return other;}}",
    "interface A<T extends Stock> {repo:T} type Ports = A<unknown>;",
    "interface A<T> {repo:T} type Ports = A<Stock | Other>;",
    "type Readonly<T> = { repo:Other }; type Ports=Readonly<{repo:Stock}>;",
    "import type {Readonly} from './missing'; type Ports=Readonly<{repo:Stock}>;",
    "interface Ports {repo:{update(): Promise<void>}}",
  ])("refuses ambiguous or opaque receiver declarations %s", (decl) => {
    expect(() => compile(decl, "Ports")).toThrow(UnfusableBarrierError);
  });

  it.each(["p[key]", "p[getKey()]", "(other as Ports)['repo']"])("refuses %s", (expr) => {
    expect(() =>
      compile("interface Ports {repo:Stock}", "Ports", "return " + expr + ".update();"),
    ).toThrow(UnfusableBarrierError);
  });
});
