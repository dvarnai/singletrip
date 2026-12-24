import { describe, expect, it } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";
import { compilePgFusePlan } from "../../src/connectors/pg/index.ts";
import {
  UnfusableBarrierError,
  createCteRowRef,
  createCteSymbolicResult,
  fuseGuard,
} from "../../src/index.ts";

describe("Symbolic CTE Taint Protection & AST Compiler Conservative Edge Cases", () => {
  describe("Symbolic CTE coercion & method-call taint tracking", () => {
    it("allows JS method calls and string coercions on symbolic rows during capture if unused in SQL, but blocks them if passed into SQL parameters", () => {
      const row = createCteRowRef("_st_r0") as {
        readonly id: string;
        readonly orgId: string;
        readonly email: { readonly toLowerCase: () => unknown };
        readonly credits: number;
      };

      // Calling .toLowerCase() on a symbolic column during capture does NOT throw TypeError!
      const loweredEmail = row.email.toLowerCase();
      // Template-literal coercion does NOT crash during capture!
      const workspaceKey = `ws_${row.orgId}`;
      // Arithmetic coercion produces NaN or tainted string
      const concatCredits = `${String(row.credits)}_pts`;

      const makeSingleReadPlan = (param: unknown) => ({
        steps: [
          {
            id: "_st_r1",
            kind: "read" as const,
            label: "downstream-query",
            payload: {
              sql: 'SELECT * FROM "workspaces" WHERE "key" = $1',
              params: [param],
            },
            resultMode: "object" as const,
            hasReturning: true,
            decodeRows: (r: readonly unknown[]) => r,
          },
        ],
        guards: [],
        sequence: [{ type: "step" as const, id: "_st_r1" }],
      });

      // Passing ANY of those JS-transformed values into SQL parameters throws UnfusableBarrierError
      // instead of silently sending garbage strings to PostgreSQL!
      expect(() => compilePgFusePlan(makeSingleReadPlan(loweredEmail))).toThrow(
        UnfusableBarrierError,
      );
      expect(() => compilePgFusePlan(makeSingleReadPlan(workspaceKey))).toThrow(
        UnfusableBarrierError,
      );
      expect(() => compilePgFusePlan(makeSingleReadPlan(concatCredits))).toThrow(
        UnfusableBarrierError,
      );
      // Even nested inside array or JSON object parameters!
      expect(() =>
        compilePgFusePlan(makeSingleReadPlan({ nested: [workspaceKey] })),
      ).toThrow(UnfusableBarrierError);
    });

    it("poisons non-SQL array transforms (.filter, .slice, .map with JS coercion) while allowing pure column .map((r) => r.ownerId)", () => {
      const symbolicRows = createCteSymbolicResult("_st_r0") as readonly {
        readonly ownerId: string;
        readonly title: string;
      }[];

      // Pure column projection `.map(r => r.ownerId)` lowers to valid SQL set subquery:
      const pureOwnerIds = symbolicRows.map((r) => r.ownerId);
      const validPlan = compilePgFusePlan({
        steps: [
          {
            id: "_st_r0",
            kind: "read",
            label: "deals",
            payload: {
              sql: 'SELECT "id", "owner_id", "title" FROM "deals"',
              params: [],
            },
            resultMode: "object",
            hasReturning: true,
            decodeRows: (r) => r,
          },
          {
            id: "_st_r1",
            kind: "read",
            label: "owners",
            payload: {
              sql: 'SELECT "id" FROM "members" WHERE "id" IN ($1)',
              params: [pureOwnerIds],
            },
            resultMode: "object",
            hasReturning: true,
            decodeRows: (r) => r,
          },
        ],
        guards: [],
        sequence: [
          { type: "step", id: "_st_r0" },
          { type: "step", id: "_st_r1" },
        ],
      });
      expect(validPlan.sql).toContain(
        'WHERE "id" IN (SELECT "_st_r0"."owner_id" FROM "_st_r0")',
      );

      // `.map(r => `prefix_${r.ownerId}`)` or `.filter(...)` passed into SQL throws UnfusableBarrierError!
      const taintedMap = symbolicRows.map((r) => `prefix_${r.ownerId}`);
      const filteredRows = symbolicRows.filter((r) => Boolean(r.title));

      for (const badParam of [taintedMap, filteredRows]) {
        expect(() =>
          compilePgFusePlan({
            steps: [
              {
                id: "_st_r1",
                kind: "read",
                label: "bad",
                payload: {
                  sql: 'SELECT * FROM "members" WHERE "id" = $1',
                  params: [badParam],
                },
                resultMode: "object",
                hasReturning: true,
                decodeRows: (r) => r,
              },
            ],
            guards: [],
            sequence: [{ type: "step", id: "_st_r1" }],
          }),
        ).toThrow(UnfusableBarrierError);
      }
    });

    it("compiles deep JSONB property paths and IN-list / negated IN-list guards accurately", () => {
      const org = createCteRowRef("_st_r0") as {
        readonly metadata: { readonly billing: { readonly tier: string } };
        readonly role: string;
      };

      const compiled = compilePgFusePlan({
        steps: [
          {
            id: "_st_r0",
            kind: "read",
            label: "org",
            payload: {
              sql: 'SELECT "id", "metadata", "role" FROM "orgs" WHERE "id" = $1',
              params: ["o1"],
            },
            resultMode: "object",
            hasReturning: true,
            decodeRows: (r) => r,
          },
        ],
        guards: [
          {
            id: "_st_g0",
            ast: fuseGuard.and([
              fuseGuard.compare(org.metadata.billing.tier, "=", "enterprise"),
              fuseGuard.inList(org.role, ["admin", "owner"], false),
              fuseGuard.inList(org.role, ["suspended"], true),
            ]),
          },
        ],
        sequence: [
          { type: "step", id: "_st_r0" },
          { type: "guard", id: "_st_g0" },
        ],
      });

      expect(compiled.sql).toContain(
        `jsonb_typeof((to_jsonb("_st_r0"."metadata") #> $2::text[])) = 'string'`,
      );
      expect(compiled.sql).toContain(`#>> '{}' END COLLATE "C") = $3`);
      expect(compiled.sql).toContain('"_st_r0"."role" = ANY($4)');
      expect(compiled.sql).toContain('"_st_r0"."role" <> ALL($5)');
      expect(compiled.params).toEqual([
        "o1",
        ["billing", "tier"],
        "enterprise",
        ["admin", "owner"],
        ["suspended"],
      ]);
    });
  });

  describe("singletrip/compiler non-linear control flow, 0-await methods, & post-await JS cutoff", () => {
    it("marks 0-await and empty async methods on @fused classes as passthrough without requiring __stExecFuse", () => {
      const code = `
        import { fused } from "singletrip";

        @fused
        export class UtilityMixedService {
          public syncHelper(x: number): number {
            return x + 1;
          }

          public async emptyAsync(): Promise<void> {}

          public async pureMathAsync(cents: number): Promise<number> {
            const fee = Math.round(cents * 0.03);
            return cents + fee;
          }
        }
      `;

      const res = transformSingleTripFused(code, { fileName: "mixed.service.ts" });
      expect(res.transformed).toBe(true);
      expect(res.code).toContain('void "__singletrip_compiled__"');
      // No DB methods exist, so no runtime import of __stExecFuse is injected!
      expect(res.code).not.toContain("__stExecFuse");
    });

    it("rejects N+1 loops, branching if/else, switch, and try/catch blocks containing database awaits", () => {
      const dynamicCases = [
        `
          export async function loopQuery(session: import('singletrip/drizzle').DrizzlePgSession, ids: string[]) {
            "use singletrip: maxStages=4";
            for (const id of ids) {
              await session.db.insert(logs).values({ id });
            }
          }
        `,
        `
          export async function whileQuery(session: import('singletrip/drizzle').DrizzlePgSession) {
            "use singletrip";
            while (true) {
              await session.db.select().from(logs);
              break;
            }
          }
        `,
        `
          export async function branchingDbAwait(session: import('singletrip/drizzle').DrizzlePgSession, flag: boolean) {
            "use singletrip";
            if (flag) {
              await session.db.update(orgs).set({ active: true });
            } else {
              await session.db.delete(orgs);
            }
          }
        `,
        `
          export async function switchDbAwait(session: import('singletrip/drizzle').DrizzlePgSession, kind: string) {
            "use singletrip";
            switch (kind) {
              case "a":
                await session.db.select().from(orgs);
                break;
            }
          }
        `,
        `
          export async function tryCatchDbAwait(session: import('singletrip/drizzle').DrizzlePgSession) {
            "use singletrip";
            try {
              await session.db.insert(orgs).values({ id: "1" });
            } catch {
              return null;
            }
          }
        `,
      ];

      for (const snippet of dynamicCases) {
        expect(() =>
          transformSingleTripFused(snippet, { fileName: "dynamic-hazard.ts" }),
        ).toThrow(UnfusableBarrierError);
      }
    });

    it("inserts capture cutoff before arbitrary post-await JS loops/destructuring while preserving single-return symbolic helper composition", () => {
      const postAwaitComplexTail = `
        export async function summarizeDeals(session: import('singletrip/drizzle').DrizzlePgSession, orgId: string) {
          "use singletrip";
          const org = await session.db.query.organizations.findFirst();
          if (!org) return null;
          const deals = await session.db.select().from(dealsTable);
          const { formattedName } = /* @singletrip-replayable */ formatOrgHeader(org);
          let totalCents = 0;
          for (const d of deals) {
            totalCents += d.amountCents;
          }
          return { formattedName, totalCents };
        }
      `;
      const complexRes = transformSingleTripFused(postAwaitComplexTail, {
        fileName: "summarize.ts",
      });
      expect(complexRes.transformed).toBe(true);
      // Cutoff emitted right after `const deals = await ...` so formatOrgHeader & for-loop only run on hydrated replay!
      expect(complexRes.code).toContain(
        "const deals = await session.db.select().from(dealsTable);\nif (__st.isCapturing) { return undefined as never; }",
      );

      // Single-return helper keeps `try { return member; }` so nested @fused callers receive symbolic CteRowRef!
      const singleReturnHelper = `
        export async function loadAdmin(session: import('singletrip/drizzle').DrizzlePgSession, id: string) {
          "use singletrip";
          const member = await /* @singletrip-replayable */ memberRepo.findById(id);
          if (!member || member.role !== "admin") throw new Error("denied");
          return member;
        }
      `;
      const helperRes = transformSingleTripFused(singleReturnHelper, {
        fileName: "helper.ts",
      });
      expect(helperRes.code).toContain(
        "if (__st.isCapturing) { try { return member; } catch { return undefined as never; } } return member;",
      );

      // Returning a DB write query directly WITHOUT `return await` still detects `hasWrites: true` and awaits inside capture!
      const implicitReturnWrite = `
        export async function createWithoutReturnAwait(session: import('singletrip/drizzle').DrizzlePgSession, actorId: string) {
          "use singletrip";
          const member = await /* @singletrip-replayable */ memberRepo.findById(actorId);
          if (!member) throw new Error("unauthorized");
          return session.db.insert(deals).values({ ownerId: member.id }).returning();
        }
      `;
      const implicitRes = transformSingleTripFused(implicitReturnWrite, {
        fileName: "implicit-return.ts",
      });
      expect(implicitRes.code).toContain("hasWrites: true");
      expect(implicitRes.code).toContain(
        "return await (session.db.insert(deals).values({ ownerId: member.id }).returning());",
      );
    });
  });
});
