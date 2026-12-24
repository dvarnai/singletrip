import os from "node:os";
import path from "node:path";
import { writeFile, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  singleTripEsbuildPlugin,
  singleTripRollupPlugin,
  singleTripVitePlugin,
  transformSingleTripFused,
} from "../../src/compiler/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";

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
    expect(stagedRes.code).toContain("withAdditionalBudget");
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
    } finally {
      await rm(tempFile, { force: true });
    }
  });
});
