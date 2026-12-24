import os from "node:os";
import path from "node:path";
import { writeFile, rm } from "node:fs/promises";
import { SourceMap } from "node:module";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { SourceMapV3 } from "../../src/compiler/index.ts";
import {
  composeV3SourceMaps,
  decodeSourceMapLines,
  encodeInlineSourceMapComment,
  singleTripEsbuildPlugin,
  singleTripRollupPlugin,
  singleTripVitePlugin,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

const markedHelpers = [
  "/* @singletrip-barrier */ const title = await makeTitle(row);",
  "const title = /* @singletrip-barrier */ await makeTitle(row);",
  "const title = await /* @singletrip-barrier */ makeTitle(row);",
];

describe("singletrip/compiler TypeScript AST transform & bundler plugins", () => {
  it("skips files without @fused or 'use singletrip' in fast bail-out path", () => {
    const plain = `export async function add(a: number, b: number) { return a + b; }`;
    const res = transformSingleTripFused(plain, { fileName: "math.ts" });
    expect(res.transformed).toBe(false);
    expect(res.code).toBe(plain);
  });

  it("lowers @fused class methods with De Morgan guards and memoized generateUuidV7()", () => {
    const input = `
      import { fused, generateUuidV7 } from "singletrip";

      export class DealService {
        @fused
        public async createDeal(session: unknown, actorId: string, cost: number) {
          const member = await getMember(session, actorId);
          if (!member || member.role !== "admin") {
            throw new Error("forbidden");
          }
          const id = generateUuidV7();
          const [created] = await session.db.insert(deals).values({ id, orgId: member.orgId }).returning();
          return { id, created };
        }
      }
    `;

    const res = transformSingleTripFused(input, { fileName: "deal.service.ts" });
    expect(res.transformed).toBe(true);
    expect(res.code).toContain("__stExecFuse");
    expect(res.code).toContain("__st.registerGuard");
    expect(res.code).toContain('__st.memo("m0", () => generateUuidV7())');
    expect(res.code).toContain("hasWrites: true");
  });

  it("rejects non-SQL async barriers, read-after-write hazards, and opaque JS guards before writes in 1-RTT mode", () => {
    const barrierBeforeWrite = `
      export async function badBarrier(session: unknown, id: string) {
        "use singletrip";
        const user = await session.db.select().from(users);
        const external = await fetch("https://example.com/verify");
        await session.db.update(users).set({ active: Boolean(external) });
        return user;
      }
    `;
    expect(() =>
      transformSingleTripFused(barrierBeforeWrite, { fileName: "barrier.ts" }),
    ).toThrow(UnfusableBarrierError);

    const readAfterWrite = `
      export async function badSnapshot(session: unknown, id: string) {
        "use singletrip";
        await session.db.insert(users).values({ id });
        const rows = await session.db.select().from(users);
        return rows;
      }
    `;
    expect(() =>
      transformSingleTripFused(readAfterWrite, { fileName: "snapshot.ts" }),
    ).toThrow(UnfusableBarrierError);

    const opaqueGuardBeforeWrite = `
      export async function badOpaqueGuard(session: unknown, id: string) {
        "use singletrip";
        const org = await session.db.query.organizations.findFirst();
        if (!customPolicyEngine.canMutate(org)) {
          throw new Error("denied");
        }
        await session.db.update(organizations).set({ credits: 0 });
      }
    `;
    expect(() =>
      transformSingleTripFused(opaqueGuardBeforeWrite, { fileName: "opaque.ts" }),
    ).toThrow(UnfusableBarrierError);
  });

  it("allows opaque JS checks in pure-read functions and partitions multi-stage @fused({ maxStages: 2 }) methods", () => {
    const pureReadWithCustomJs = `
      export async function readOnlyCheck(session: unknown, id: string) {
        "use singletrip";
        const deal = await session.db.query.deals.findFirst();
        if (!customPolicyEngine.canView(deal)) {
          throw new Error("denied");
        }
        const org = await session.db.query.organizations.findFirst();
        return { deal, org };
      }
    `;
    const pureRes = transformSingleTripFused(pureReadWithCustomJs, {
      fileName: "pure-read.ts",
    });
    expect(pureRes.transformed).toBe(true);
    expect(pureRes.code).toContain("hasWrites: false");

    const stagedMethod = `
      import { fused } from "singletrip";
      export class AuthService {
        @fused({ maxStages: 2 })
        public async verifyAndAudit(session: unknown, token: Uint8Array) {
          const member = await session.db.query.members.findFirst();
          if (!member) throw new Error("missing");
          const digest = await crypto.subtle.digest("SHA-256", token);
          const [log] = await session.db.insert(auditLogs).values({ hash: digest.byteLength }).returning();
          return { member, log };
        }
      }
    `;
    const stagedRes = transformSingleTripFused(stagedMethod, {
      fileName: "auth.service.ts",
    });
    expect(stagedRes.transformed).toBe(true);
    expect(stagedRes.code).toContain("stageAllowance");
    expect(stagedRes.code).toContain("fused:stage-2");
  });

  it("exposes working Vite, Rollup, and esbuild plugin adapters", async () => {
    const sample = `
      export async function handler(session: unknown) {
        "use singletrip";
        const rows = await session.db.select().from(items);
        return rows;
      }
    `;
    const vite = singleTripVitePlugin();
    const rollup = singleTripRollupPlugin();
    expect(vite.transform(sample, "/app/src/routes.ts?import")?.code).toContain(
      "__stExecFuse",
    );
    expect(vite.transform(sample, "/app/node_modules/pkg/index.ts")).toBeNull();
    expect(rollup.transform(sample, "/app/src/routes.ts")?.code).toContain(
      "__stExecFuse",
    );

    const tempFile = path.join(
      os.tmpdir(),
      `singletrip-esbuild-test-${String(Date.now())}.ts`,
    );
    await writeFile(tempFile, sample, "utf8");
    try {
      let capturedCallback:
        | ((args: { readonly path: string }) => Promise<{
            readonly contents: string;
            readonly loader: "ts" | "tsx" | "js" | "jsx";
          } | null>)
        | undefined;

      const esbuildPlugin = singleTripEsbuildPlugin();
      esbuildPlugin.setup({
        onLoad(_opts, cb) {
          capturedCallback = cb;
        },
      });

      const loaded = await capturedCallback?.({ path: tempFile });
      expect(loaded?.loader).toBe("ts");
      expect(loaded?.contents).toContain("__stExecFuse");
      expect(loaded?.contents).toContain(
        "//# sourceMappingURL=data:application/json;charset=utf-8;base64,",
      );
    } finally {
      await rm(tempFile, { force: true });
    }
  });

  it("emits a V3 map for a single-stage transform and preserves untouched code", () => {
    const originalLines = [
      'import { fused } from "singletrip";',
      "",
      "export class MappedService {",
      "  @fused",
      "  public async checkAndLoad(session: unknown, id: string) {",
      "    const row = await session.db.select().from(items);",
      "    if (!row) {",
      '      throw new Error("EXACT_THROW_LINE_8");',
      "    }",
      "    return row;",
      "  }",
      "",
      "  public postMethodError(): never {",
      '    throw new Error("EXACT_POST_LINE_14");',
      "  }",
      "}",
    ];
    const source = originalLines.join("\n");

    const disabled = transformSingleTripFused(source, {
      fileName: "mapped.service.ts",
      sourcemap: false,
    });
    expect(disabled.map).toBeNull();

    const res = transformSingleTripFused(source, { fileName: "mapped.service.ts" });
    expect(res.map).not.toBeNull();
    expect(res.map?.version).toBe(3);
    expect(res.map?.sources).toEqual(["mapped.service.ts"]);
    expect(res.map?.sourcesContent).toEqual([source]);

    const genLines = res.code.split("\n");
    const decoded = res.map ? decodeSourceMapLines(res.map) : [];

    const throwIdxInFused = genLines.findIndex((l) => l.includes("EXACT_THROW_LINE_8"));
    expect(throwIdxInFused).toBeGreaterThan(0);
    // 0-based line 7 === 1-based line 8!
    expect(decoded[throwIdxInFused]?.[0]?.origLine).toBe(7);

    const throwIdxAfterFused = genLines.findIndex((l) =>
      l.includes("EXACT_POST_LINE_14"),
    );
    expect(throwIdxAfterFused).toBeGreaterThan(throwIdxInFused);
    // 0-based line 13 === 1-based line 14!
    expect(decoded[throwIdxAfterFused]?.[0]?.origLine).toBe(13);

    // Vite & Rollup return non-null V3 map objects; inline encoder round-trips JSON cleanly:
    const viteOut = singleTripVitePlugin().transform(source, "/app/mapped.service.ts");
    expect(viteOut?.map?.version).toBe(3);
    if (res.map) {
      const inline = encodeInlineSourceMapComment(res.map);
      expect(inline.startsWith("//# sourceMappingURL=data:application/json;")).toBe(true);
    }
  });

  it("maps both stages and a barrier back through TypeScript to the original lines", () => {
    const fileName = "staged.service.ts";
    const original = [
      "export async function rename(session: Session) {",
      '  "use singletrip: maxStages=2";',
      "  const item = await session.db.query.items.findFirst();",
      "  if (!item)",
      '    throw new Error("MISSING_ITEM");',
      "  const result = await fetch(item.url);",
      "  const saved = await session.db.update(items).set({ status: result.status });",
      "  if (!saved) {",
      '    throw new Error("MISSING_UPDATE");',
      "  }",
      "  return saved;",
      "}",
    ];
    const transformed = transformSingleTripFused(original.join("\n"), { fileName });
    expect(transformed.code).toContain("fused:stage-2");
    const js = ts.transpileModule(transformed.code, {
      fileName,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        sourceMap: true,
      },
    });
    if (!transformed.map || !js.sourceMapText) {
      throw new Error("Both compilation steps must produce a source map");
    }
    const composed = composeV3SourceMaps(
      transformed.map,
      JSON.parse(js.sourceMapText) as SourceMapV3,
    );
    const reader = new SourceMap({
      file: "staged.service.js",
      sourceRoot: "",
      sourcesContent: [],
      ...composed,
    });
    const generated = js.outputText.split("\n");
    for (const fragment of [
      "findFirst",
      "MISSING_ITEM",
      "fetch(",
      "update(",
      "MISSING_UPDATE",
    ]) {
      const line = generated.findIndex((text) => text.includes(fragment));
      const column = generated[line]?.indexOf(fragment) ?? -1;
      const originalLine = original.findIndex((text) => text.includes(fragment));
      expect(line).toBeGreaterThan(-1);
      expect(reader.findEntry(line, column), fragment).toMatchObject({
        originalSource: fileName,
        originalLine,
      });
    }
  });

  it("rejects a marked async helper before a write without an explicit second stage", () => {
    for (const statement of markedHelpers) {
      const source = `async function save(session: Session) {
        "use singletrip";
        const row = await session.db.query.items.findFirst();
        ${statement}
        await session.db.update(items).set({ title });
      }`;
      expect(() => transformSingleTripFused(source)).toThrow(UnfusableBarrierError);
    }
  });

  it("reports each unclassified await at its original line without changing the fused plan", () => {
    const source = [
      "async function ordinary() { await ignored(); }",
      "async function route(session) {",
      '  "use singletrip";',
      "  const lookup = async () => await ignoredInCallback();",
      "  const member = await session.db.query.members.findFirst();",
      "  const label =",
      '    await formatLabel(member, "private argument");',
      "  return label;",
      "}",
      "@fused class Audit {",
      "  async run(session) {",
      "    const details = await this.lookupDetails(session);",
      "    await session.db.insert(logs).values({ details });",
      "  }",
      "}",
    ].join("\r\n");
    const result = transformSingleTripFused(source, {
      fileName: "services/audit.ts",
      sourcemap: false,
    });
    expect(result.transformed).toBe(true);
    expect(result.code).toContain("hasWrites: true");
    expect(result.code).not.toContain("stageAllowance");
    expect(result.diagnostics.map(({ file, line }) => ({ file, line }))).toEqual([
      { file: "services/audit.ts", line: 7 },
      { file: "services/audit.ts", line: 12 },
    ]);
    expect(result.diagnostics[0]?.message).toContain("formatLabel");
    expect(result.diagnostics[1]?.message).toContain("lookupDetails");
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.message).toContain("may run twice");
      expect(diagnostic.message).toContain("/* @singletrip-barrier */");
      expect(diagnostic.message).not.toContain("private argument");
    }
  });

  it("omits replay diagnostics for SQL and marked helpers outside fused stages", () => {
    for (const statement of markedHelpers) {
      const source = `async function save(session: Session) {
        "use singletrip: maxStages=2";
        const row = await session.db.query.items.findFirst();
        ${statement}
        await session.db.update(items).set({ title });
      }`;
      const result = transformSingleTripFused(source);
      expect(result.code).toContain("fused:stage-2");
      expect(result.diagnostics).toEqual([]);
    }
  });
});
