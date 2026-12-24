import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  singleTripRollupPlugin,
  singleTripVitePlugin,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";
import { nodeSourceFlags } from "../fixtures/node-source-flags.ts";

function route(statement: string) {
  return [
    "export async function route(session: import('singletrip/drizzle').DrizzlePgSession, pgSession: import('singletrip/pg').PgSingleTripSession) {",
    '  "use singletrip: maxStages=3";',
    "  const rows = await session.db.select().from(items);",
    "  " + statement,
    "  return rows;",
    "}",
  ].join("\r\n");
}

function compile(statement: string) {
  return transformSingleTripFused(route(statement), {
    fileName: "routes/audit.ts",
    sourcemap: false,
  });
}

describe("Calls in transformed code must have a replay contract", () => {
  it.each([
    "await sendReceipt();",
    "await notifier.map(value => value);",
    "await notifier.filter(value => value);",
    "rows.map(rows => rows.map(value => value));",
    "const String = notify; String(rows);",
    "const Math = telemetry; Math.round(1);",
    "const Promise = notifications; await Promise.all([session.db.select()]);",
    "const Date = logger; Date.now();",
    "const Error = logger; throw new Error('test');",
    "const eq = notify; await session.db.select().where(eq(rows));",
    "await session.db.select().where(eq(rows));",
    "await pgSession.db.query(pgSql`SELECT 1`);",
    "const generateUuidV7 = notify; generateUuidV7();",
    "await pendingThenable;",
    "class Event extends sendReceipt() {}",
    "rows.map(() => Date.now());",
    "randomUUID();",
    "generateUuidV7();",
    "if (rows.length > Date.now()) return null;",
    "await Promise.all(rows.map(row => session.db.insert(items).values(row)));",
    "await (flag ? session.db.update(items) : session.db.delete(items));",
    "return flag ? session.db.update(items) : null;",
    "const a = await session.db.update(items), b = await session.db.select();",
    "await Promise.all([session.db.select(), session.db.update(items)]);",
    "await /* @singletrip-replayable */ Promise.all([session.db.update(items), session.db.select()]);",
    "session.db.update(items).set({value: 1});",
    "await service.sendReceipt(rows);",
    "await service?.send?.(rows);",
    'await service["send"](rows);',
    "await (sendReceipt as Sender)(rows);",
    "await (flag ? sendReceipt : logEvent)(rows);",
    "await Promise.all([pgSession.db.query('SELECT 1'), sendReceipt()]);",
    "await pgSession.db.query('SELECT 1', [sendReceipt()]);",
    "await pgSession.db.query('SELECT 1', [/* @singletrip-replayable */ normalize(rows)]);",
    "await sendReceipt(pgSession.db.query('SELECT 1'));",
    "await session.db.insert(items).values({id: nextExternalId()});",
    "await mailer.update(rows);",
    "await audit.query(rows);",
    "await mailer.send('pgSession.db.query(foo)');",
    "await mailer.send(/* db.select() */ rows);",
    "await fetch('https://example.test/');",
    "void sendReceipt();",
    "console.log(rows);",
    "return sendReceipt();",
    "return { value: sendReceipt() };",
    "if (canSend(rows)) throw new Error('x');",
    "new Worker('script.js');",
    "track`event`;",
    "rows.map((row) => mailer.send(row));",
    "rows.map(sendReceipt);",
    "(() => sendReceipt())();",
    "await pgSession.db.query('SELECT 1').then(sendReceipt);",
    "await Promise.all([pgSession.db.query('SELECT 1'), /* @singletrip-replayable */ lookup(), logEvent()]);",
    "await /* @singletrip-replayable */ wrap(sendReceipt());",
    "await /* @singletrip-replayable */ createSender().send();",
    "/* @singletrip-replayable */ const a = first(), b = second();",
    "/* @singletrip-replayable */ await first(); await second();",
    "await /* @singletrip-replayable-other */ sendReceipt();",
    'const note = "/* @singletrip-replayable */"; await sendReceipt();',
    "// /* @singletrip-replayable */\n  await sendReceipt();",
    "/* mention /* @singletrip-replayable */ await sendReceipt();",
    "/* @singletrip-barrier */ await sendReceipt(pgSession.db.query('SELECT 1'));",
  ])("rejects %s even with additional stages", (statement) => {
    expect(() => compile(statement)).toThrow(UnfusableBarrierError);
  });

  it("checks source bindings of SQL helpers and shadowed parameters", () => {
    const query = route("await session.db.select().where(eq(items.id, 1));");
    const example = 'import { eq } from "drizzle-orm";\n' + query;
    expect(transformSingleTripFused(example).transformed).toBe(true);
    for (const unsafe of [
      example.replace("drizzle-orm", "./side-effects"),
      example.replace("import { eq }", "import type { eq }"),
      example.replace("{ eq }", "{ notify as eq }"),
      example.replace("route(session:", "route(eq, session:"),
    ]) {
      expect(() => transformSingleTripFused(unsafe)).toThrow(UnfusableBarrierError);
    }
  });

  it("checks calls in JSX expressions in fused routes", () => {
    expect(() =>
      transformSingleTripFused(route("return <div>{sendReceipt()}</div>;"), {
        fileName: "route.tsx",
      }),
    ).toThrow(/sendReceipt/u);
  });

  it("reports the original call location and remediation without including arguments", () => {
    expect.assertions(6);
    try {
      compile('const result =\n    await system.notify("private argument");');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(UnfusableBarrierError);
      expect(error).toHaveProperty("location", "routes/audit.ts:5");
      const message = (error as Error).message;
      expect(message).toContain("notify");
      expect(message).toContain("/* @singletrip-replayable */");
      expect(message).toContain("/* @singletrip-barrier */");
      expect(message).not.toContain("private argument");
    }
  });

  it.each([
    "/* @singletrip-replayable */ const value = await service.lookup(rows);",
    "const value = /* @singletrip-replayable */ await service.lookup(rows);",
    "const value = await /* @singletrip-replayable */ service.lookup(rows);",
    "const value = await (/* @singletrip-replayable */ service.lookup(rows));",
    "const value = /* @singletrip-replayable */ normalize(rows);",
    "await Promise.all([pgSession.db.query('SELECT 1'), /* @singletrip-replayable */ service.lookup(rows)]);",
    "const value = /* @singletrip-replayable */ wrap(/* @singletrip-replayable */ normalize(rows));",
    "await /* @singletrip-replayable */ service?.lookup?.(rows);",
    "await pgSession.db.query('SELECT 1', [/* @singletrip-replayable */ normalize(42)]);",
    "await pgSession.db.query('SELECT 1 /* fetch() */');",
    "const first = rows.map(row => row.id);",
    "const now = Date.now();",
    "return /* @singletrip-replayable */ service.lookup(rows);",
  ])("retains a single plan for %s", (statement) => {
    const result = compile(statement);
    expect(result.transformed).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).not.toContain("stageAllowance");
  });

  it.each([
    "await session.db.update(items); return /* @singletrip-replayable */ lookup();",
    'await pgSession.db.query("/* comment */ UPDATE items SET count = 1"); await session.db.select().from(items);',
  ])("maintains snapshot checks for %s", (source) => {
    expect(() =>
      transformSingleTripFused(route(source).replace("maxStages=3", "maxStages=1")),
    ).toThrow(/read after mutation/u);
  });

  it("preserves write checks for replayable calls", () => {
    expect(
      () =>
        compile(
          "await session.db.update(items).set({value: 1}); await /* @singletrip-replayable */ readNext();",
        ).code,
    ).not.toThrow();
    const restricted = route(
      "await session.db.update(items).set({value: 1}); await /* @singletrip-replayable */ readNext();",
    ).replace("maxStages=3", "maxStages=1");
    expect(() => transformSingleTripFused(restricted)).toThrow(/read after mutation/u);
  });

  it("checks decorators and file directives while leaving ordinary functions untouched", () => {
    for (const text of [
      "@fused class Audit { async run() { await notify(); } }",
      "class Audit { @fused async run() { await notify(); } }",
      '"use singletrip"; export async function run() { await notify(); }',
      '"use singletrip"; export const run = async () => await notify();',
      'export const run = async () => { "use singletrip"; await notify(); };',
    ]) {
      expect(() => transformSingleTripFused(text)).toThrow(UnfusableBarrierError);
    }
    const source =
      'import { generateUuidV7 } from "singletrip";\nexport async function normal(){ await notify(); }\n' +
      route("const id = generateUuidV7();");
    expect(transformSingleTripFused(source).code).toContain(
      "normal(){ await notify(); }",
    );
  });

  it("fails both bundler transforms before emitting code", () => {
    for (const plugin of [singleTripRollupPlugin(), singleTripVitePlugin()]) {
      expect(() =>
        plugin.transform(route("await service.send();"), "billing.ts"),
      ).toThrow(UnfusableBarrierError);
    }
  });

  it("prevents Node from evaluating the module at all on an unsafe call", async () => {
    const directory = await mkdtemp(join(tmpdir(), "singletrip-effects-"));
    try {
      const file = join(directory, "effect.ts");
      await writeFile(
        file,
        'process.stdout.write("MODULE EXECUTED");\n' + route("await service.send();"),
      );
      const register = pathToFileURL(
        resolve(import.meta.dirname, "../../src/compiler/register.ts"),
      ).href;
      const execution = promisify(execFile)(process.execPath, [
        ...nodeSourceFlags,
        "--import",
        register,
        file,
      ]);
      await expect(execution).rejects.toHaveProperty("stdout", "");
      await expect(execution).rejects.toThrow("UnfusableBarrierError");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
