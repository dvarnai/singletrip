import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";

const declarations = `
  import type {PgSingleTripSession as Session} from "singletrip/pg";
  const data = {get key(){return notify();}, ordinary: 42};
  const alias = data;
  const keyName = "key";
  const shaped: {key:number} = {get key(){return notify();}};
  const cast = data as {key:number};
  const config = {get text(){return notify();}};
  class Input {
    get key(){ return notify(); }
    static get token(){ return notify(); }
    ordinary = 42;
  }
`;

function direct(body: string) {
  return transformSingleTripFused(`${declarations}
    async function run(s:Session, input:Input) {
      "use singletrip";
      ${body}
    }`);
}

function wrapper(body: string) {
  return transformSingleTripFused(`${declarations}
    class Store {
      constructor(private s:Session){}
      read(input:Input) {
        ${body}
      }
    }
    async function run(store:Store, input:Input) {
      "use singletrip";
      return store.read(input);
    }`);
}

describe("Visible getter reads in replayed expressions", () => {
  it.each([
    'return s.db.query("SELECT $1", [data.key]);',
    'return s.db.query("SELECT $1", [alias["key"]]);',
    'return s.db.query("SELECT $1", [alias[keyName]]);',
    'return s.db.query("SELECT $1", [shaped.key]);',
    'return s.db.query("SELECT $1", [cast.key]);',
    'return s.db.query("SELECT $1", [input.key]);',
    'return s.db.query("SELECT $1", [Input.token]);',
    'const {key:id} = data; return s.db.query("SELECT $1",[id]);',
    'const id = input.key; return s.db.query("SELECT $1",[id]);',
    "return s.db.query(config);",
    "return s.db.query({...config});",
  ])("rejects a getter in %s", (body) => {
    expect(() => direct(body)).toThrow(/getter/iu);
    expect(() => wrapper(body.replace("s.db", "this.s.db"))).toThrow(/getter/iu);
  });

  it("checks a module-level concise arrow over a typed getter", () => {
    expect(() =>
      transformSingleTripFused(`"use singletrip";
      ${declarations}
      const read = async (s:Session,input:Input) => s.db.query("SELECT $1",[input.key]);`),
    ).toThrow(/getter/iu);
  });

  it("checks an inherited getter on a class imported from another source", () => {
    const dir = mkdtempSync(join(tmpdir(), "singletrip-getter-"));
    try {
      writeFileSync(
        join(dir, "input.ts"),
        "class Base { get id(){return notify();} } export class Request extends Base {}",
      );
      const source = `${declarations}
        import {Request} from "./input";
        async function run(s: Session, request:Request){
          "use singletrip";
          return s.db.query("SELECT $1", [request.id]);
        }`;
      expect(() =>
        transformSingleTripFused(source, { fileName: join(dir, "service.ts") }),
      ).toThrow(/getter/iu);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows unrelated data properties and an effect behind a trailing barrier", () => {
    expect(direct('return s.db.query("SELECT $1",[input.ordinary]);').transformed).toBe(
      true,
    );
    expect(
      wrapper('return this.s.db.query("SELECT $1",[data.ordinary]);').transformed,
    ).toBe(true);
    expect(
      direct(
        'await s.db.query("SELECT 1"); /* @singletrip-barrier */ await send(data.key);',
      ).code,
    ).toContain("__stAssertStandalone");
  });
});
