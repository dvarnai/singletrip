# Cross-`await` Query Fusion Plan (`@fused`, `"use singletrip"`, & `singletrip/compiler`)

**Status:** Implemented (see [Cross-`await` Query Fusion Guide](./cross-await-fusion.md))  
**Target:** Compile sequential `READ -> CHECK (JS) -> READ -> CHECK (JS) -> WRITE` TypeScript `async/await` methods and route handlers into **1-RTT PostgreSQL CTE plans** across Drizzle, Kysely, and raw `node-postgres` (`pg`)—with **zero wrapper nesting** via Stage-3 `@fused` decorators and `"use singletrip"` directives.

---

## 1. Developer Surface: Zero-Indentation `@fused` & `"use singletrip"`

Instead of forcing developers to wrap every service method in an indented `fuse(session, async () => { ... })` callback, cross-`await` fusion uses two idiomatic, zero-nesting entrypoints that compile to the exact same runtime IR:

### A. Stage-3 Class & Method Decorator (`@fused`) for Services & Repositories

Works with standard ECMAScript / TypeScript 5+ Stage-3 decorators (zero `experimentalDecorators` required), either on individual `async` methods or once on an entire service class:

```ts
import { eq, sql } from "drizzle-orm";
import { fused } from "singletrip";

@fused
export class BillingService {
  public async purchaseCredits(session: AppSession, actorId: string, cost: number) {
    const memberRepo = new MemberRepository(session);
    const member = await memberRepo.findById(actorId);
    if (!member) {
      throw new UnauthorizedError();
    }
    if (member.role !== "admin" || !member.isActive) {
      throw new ForbiddenError(`Role ${member.role} cannot modify billing`);
    }

    // Depends on `member.orgId` from the first await!
    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, member.orgId),
    });
    if (!org || org.credits < cost) {
      throw new ConflictError("Insufficient credits");
    }

    const [updated] = await session.db
      .update(organizations)
      .set({ credits: sql`${organizations.credits} - ${cost}` })
      .where(eq(organizations.id, org.id))
      .returning();

    return { member, org, updated };
  }

  @fused({ maxStages: 2 })
  public async purchaseWithStripe(session: AppSession, actorId: string, cost: number) {
    // Stage 1 (1 RTT) -> await stripe.paymentIntents.create(...) -> Stage 2 (1 RTT)
  }
}
```

- **Automatic `session` Discovery:** `@fused` resolves the active `SingleTripSession` automatically from `this.session` (for request-scoped services `new BillingService(session)`) or by detecting the `SingleTripSession` argument in the method's parameter list (`session` / structural `coordinator` check).
- **Native Runtime Fallback Hook:** Because `@fused` is both a compile-time AST target and a real runtime Stage-3 decorator, if a method ever runs outside the bundler (e.g. an ad-hoc `tsx` script), `@fused`'s runtime wrapper intercepts the call deterministically (`"error"` in strict CI/prod or `"staged"` fallback when configured).

### B. `"use singletrip"` Directive Prologue for Route Handlers & Standalone Functions

Because JavaScript/TypeScript syntax only permits `@decorators` on `class` declarations and class members, standalone `async function`s and inline Hono / `itty-router` / Express route handlers use a standard ECMAScript directive prologue (file-level or function-level, zero extra imports, zero indentation):

```ts
app.post("/api/deals/:id/purchase", async (c) => {
  "use singletrip";
  const session = st.getSession(c);

  const deal = await getDeal(session, c.req.param("id"));
  if (!deal) {
    throw new NotFoundError();
  }

  const org = await getOrg(session, deal.orgId);
  return c.json({ deal, org });
});
```

Placing `"use singletrip";` at the top of a module (`src/routes/deals.ts`) fuses every `async` function or method in that file that interacts with a `SingleTripSession`.

### C. Re-Entrant Service Composition (`@Transactional(REQUIRED)` Semantics)

When an outer `@fused` method (e.g. `CheckoutService.checkout`) calls an inner `@fused` method (e.g. `AuthService.requireAdmin` or `BillingService.debitCredits`) on the **same `SingleTripSession`**:

- The **outermost** `@fused` / `"use singletrip"` frame opens the symbolic CTE plan on `session.coordinator` and flushes the 1-RTT SQL envelope upon completion.
- Any **nested** `@fused` / `"use singletrip"` call detects the active plan on `session.coordinator` and **appends its reads, synthesized guards, and writes into the outer CTE plan** rather than flushing early.
- Result: clean, modular service decomposition still executes the entire call tree in **1 wire round trip**.

---

## 2. Core Architectural Insight: Fast Syntactic AST Pass + Symbolic `CteColumnToken` Parameters

A naive TypeScript-to-SQL compiler tries to statically parse Drizzle/Kysely method chains across files using `ts.TypeChecker`, which slows down builds and breaks across helper boundaries.

Instead, `singletrip` splits responsibility between a **fast `< 1ms` per-file syntactic AST transform** and **symbolic parameter tokens at the `SingleTripPgClient` driver boundary**:

1. **Symbolic Capture Pass (0 Network I/O):**
   - Before touching PostgreSQL, `executeCompiledFusePlan` runs each extracted query factory in a **symbolic capture context** on `session.coordinator`.
   - Query 0 (`memberRepo.findById(actorId)`) records its SQL + params (`_st_r0_member`) and immediately yields a **`CteRowRef` Proxy**.
   - Evaluating `member.orgId` (inline in Drizzle `eq(...)`, Kysely `.where(...)`, or passed into `orgRepo.findById(member.orgId)`) returns a **`CteColumnToken` sentinel**:
     ```ts
     {
       [CTE_COLUMN_TOKEN]: true,
       stepId: "_st_r0_member",
       propertyPath: ["orgId"],
       cardinality: "scalar"
     }
     ```
2. **Transparent Passage Through Any ORM:**
   - Drizzle, Kysely, Knex, and raw `pg` treat `member.orgId` as an opaque bind parameter value (`$1`) and pass it straight into `SingleTripPgClient.query(text, values)` inside `values`.
3. **Driver-Level SQL Substitution & Column Resolution (`orgId` -> `"org_id"`):**
   - `compilePgFusePlan` scans `values`:
     - Normal JS values (`actorId`, `cost`) become bound PostgreSQL parameters (`$1`, `$2`, ...).
     - Any `CteColumnToken` replaces its `$k` placeholder with `(SELECT "_st_r0_member"."org_id" FROM "_st_r0_member" LIMIT 1)`.
   - `singletrip/drizzle` attaches `fieldToColumnMap` (`{ orgId: "org_id", isActive: "is_active" }`) from Drizzle's runtime `SelectedFieldsOrdered` / relational table config.
   - `singletrip/pg` maps `propertyPath[0]` to a validated, double-quoted SQL identifier (`"org_id"`), with an optional `columnNameResolver` (e.g. for Kysely `CamelCasePlugin`) and JSONB path extraction (`"metadata"#>>'{tier}'`) for nested properties.
   - Calling `.map(fn)` on a multi-row `CteResultListRef` produces a `CteColumnSetToken`, lowering `WHERE "id" = ANY($k)` / `IN ($k)` into `WHERE "id" = ANY(SELECT "owner_id" FROM "_st_r0_deals")`.

---

## 3. Two Lowering Modes: Pure-Read vs Read-Guard-Write

### Mode A: Pure-Read Methods (0 Writes)

- **Dependent CTE Envelope + Unmodified Local JS Replay:**
  - All reads (`_st_r0`, `_st_r1`, ...) fuse into **1 read CTE envelope** (with optional `WHERE EXISTS (SELECT 1 FROM "_st_r0")` `One-Time Filter` gating when preceded by `if (!row) throw ...`).
  - Even non-SQL JS checks (`if (!customPolicyEngine.canView(deal, scopes))`, Zod parsing, regexes) work seamlessly because reads have zero DB side effects.
  - Once the 1-RTT response returns `{ r0, r1, ... }`, the generated method replays the original JS body verbatim in `0ms`, preserving exact `Error` classes, closures, and stack traces.

### Mode B: Read-Guard-Write Methods (1+ Mutations)

- **De Morgan Guard Synthesis + Atomic Guarded CTE + Post-Trip JS Error Replay:**
  1. **Guard Lowering:** Every `if (<abortCondition>) throw/return` upstream of a write (`INSERT`/`UPDATE`/`DELETE`) lowers `!(<abortCondition>)` via De Morgan's laws into a dialect-agnostic `FuseGuardAst` (`Exists`, `===`/`!==`/`<`/`<=`/`>`/`>=`, `IS NULL`/`IS NOT NULL`, `IS TRUE`, `AND`/`OR`/`NOT`, `.includes` -> `= ANY($k)`).
  2. **Concurrency & TOCTOU Protection Without `FOR UPDATE`:**
     - PostgreSQL forbids `SELECT ... FOR UPDATE` inside a `WITH` subquery.
     - Whenever a guard checks a predicate on the **same target table & row** being modified (e.g., `if (org.credits < cost) throw ...` before `UPDATE organizations`), `compilePgFusePlan` **also pushes `AND "organizations"."credits" >= $3` directly onto the `UPDATE`/`DELETE` `WHERE` clause**, guaranteeing atomic row-lock re-evaluation under `READ COMMITTED` (`EvalPlanQual`) with zero TOCTOU race.
  3. **Unified CTE Envelope (`/* singletrip:fuse <file>:<line> */`):**
     - Interleaves `_st_r*` read CTEs, lazy `CASE WHEN` `_st_g*` guard CTEs, `_st_guard_summary`, and `One-Time Filter`-gated `_st_w*` write CTEs in **1 SQL statement**, returning `{ ok, guards, r0, r1, ..., w0 }`.
  4. **Dynamic Error Message Replay:**
     - Because `"r0"` (`member`) and `"r1"` (`org`) return in the same 1-RTT JSON payload even when `"ok"` is `false` (while `_st_w0` executed `0` loops and performed `0` writes), the generated JS runs your original `if` statements against the returned rows—so ``throw new ForbiddenError(`Role ${member.role} cannot modify billing`)`` interpolates the real `member.role` accurately!

---

## 4. Safety Rails & Hard SQL Boundaries

1. **Non-SQL Barriers Before Writes (`await argon2.verify(...)`, `await fetch(...)`, or opaque JS calls in `if (...)` before a write):**
   - **Strict Default (`maxStages: 1`):** Compile-time `UnfusableBarrierError` pointing to the exact file, line, and expression.
   - **Explicit Staged Mode (`@fused({ maxStages: 2 })` or `"use singletrip: maxStages=2"`):** Automatically partitions the method at the barrier into **Stage 1 (1 RTT fused reads)** -> **JS async barrier** -> **Stage 2 (1 RTT fused guarded writes via `session.withAdditionalBudget`)**.
2. **Read-After-Write Snapshot Hazard:**
   - Because all CTEs in a single PostgreSQL `WITH` statement share the pre-statement MVCC snapshot, any base-table `SELECT` placed _after_ a mutation in `maxStages: 1` mode produces a compile-time error guiding the author to `.returning()` or `{ maxStages: 2 }`.
3. **Same-Table Multi-Write Overlap Check:**
   - Warns/guards against two sibling CTEs updating the same target table without disjoint predicates.

---

## 5. Module Layout & 6-Layer Dependency Boundaries

```text
Layer 1: singletrip (src/core/)
  ├── fused.ts                        # @fused Stage-3 class/method decorator & executeCompiledFusePlan
  ├── symbolic-cte-proxy.ts           # CteRowRef, CteResultListRef, CteColumnToken, CteColumnSetToken
  ├── errors/
  │   ├── unfusable-barrier-error.ts
  │   └── untransformed-fuse-error.ts
  ├── interfaces/
  │   └── compiled-fuse-plan.ts
  └── types/
      ├── fused-options.ts
      ├── fuse-guard-ast.ts
      ├── fuse-step-spec.ts
      └── unified-plan-response.ts

Layer 2: singletrip/pg (src/connectors/pg/)
  ├── pg-fuse-compiler.ts             # compilePgFusePlan (CteColumnToken substitution + FuseGuardAst + TOCTOU pushdown)
  └── postgres-connector.ts           # executeUnifiedPlan(plan) in 1 wire RTT

Layer 3: singletrip/drizzle (src/orm/drizzle/)
  └── drizzle-column-map.ts           # Extracts JS property -> SQL column map from Drizzle fields/schema

Layer 6: singletrip/compiler (src/compiler/ — Build-Time Only, Zero Worker Runtime Weight)
  ├── index.ts                        # Public compiler entrypoint
  ├── transform-fused.ts              # Lowers @fused classes/methods & "use singletrip" functions/files (<1ms/file)
  ├── guard-ast-lowering.ts           # JS conditions -> FuseGuardAst + De Morgan negation
  ├── cfg-stage-partitioner.ts        # Stage splitting, barrier detection, and read-after-write validation
  └── unplugin.ts                     # singleTripUnplugin, singleTripVitePlugin, singleTripEsbuildPlugin, singleTripRollupPlugin
```

---

## 6. Phased Implementation Roadmap

1. **Phase 1 — Symbolic `CteColumnToken`, Re-Entrant Plan Context, & Unified PG CTE Compiler:**
   - Implement `@fused` runtime decorator, re-entrant `session.coordinator` plan joining, `CteRowRef` / `CteColumnToken`, Drizzle `fieldToColumnMap`, and `compilePgFusePlan` (`executeUnifiedPlan`), verified with unit + Docker PostgreSQL 16 tests (including concurrent TOCTOU race tests).
2. **Phase 2 — TypeScript AST Transform (`transformSingleTripFused`):**
   - Lower `@fused` classes/methods and `"use singletrip"` functions/files via `ts.createSourceFile` + `magic-string` V3 source maps, supporting Mode A (pure-read speculative replay), Mode B (De Morgan guard synthesis + unified CTE), and compile-time safety diagnostics.
3. **Phase 3 — `unplugin` Bundler Adapters & End-to-End Docker Integration Suite:**
   - Ship Vite / Vitest / Cloudflare `wrangler` (esbuild) / Rollup plugins under `singletrip/compiler`, wire `singleTripVitePlugin()` into `vitest.config.ts`, and verify `@fused` services (including nested `@fused` service-to-service calls!) and `"use singletrip"` Hono routes executing in **1 wire RTT** against PostgreSQL 16.
4. **Phase 4 — Architecture Gate & Documentation Sync:**
   - Extend `scripts/quality/check-architecture.mjs` for `src/compiler/` and 8-entrypoint export doc sync, update `README.md` + `docs/`, and pass `npm run quality` with 0 errors and 0 warnings.
