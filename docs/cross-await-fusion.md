# Cross-`await` Query Fusion (`@fused`, `"use singletrip"`, & `singletrip/compiler`)

`singletrip` includes a build-time TypeScript AST transform (`singletrip/compiler`) and cooperative symbolic CTE runtime (`@fused` & `"use singletrip"`) that automatically compiles sequential `READ -> CHECK (JS) -> READ -> CHECK (JS) -> WRITE` `async/await` methods into **1-RTT PostgreSQL CTE plans** across Drizzle, Kysely, `CoalescingRepository`, and raw `node-postgres` (`pg`).

---

**Experimental.** Prefer explicit batching for independent reads. Fusion runs a capture pass with symbolic database rows and a replay pass with actual rows. Application code in the stage can execute twice. Keep I/O, logging, counters and other effects outside the stage. Use a fresh request-scoped session and deterministic control flow.

## 1. Zero-Indentation Developer Entrypoints

### A. Stage-3 `@fused` Class & Method Decorator

Decorate individual `async` service methods—or an entire service `class`—with `@fused` from `singletrip`:

```ts
import { eq, sql } from "drizzle-orm";
import { fused, generateUuidV7 } from "singletrip";

@fused
export class DealCheckoutService {
  public async purchaseDeal(
    session: AppSession,
    actorId: string,
    cost: number,
    title: string,
  ) {
    const memberRepo = new MemberRepository(session);
    const member = await memberRepo.findById(actorId);
    if (!member) {
      throw new UnauthorizedError();
    }
    if (member.role !== "admin") {
      throw new ForbiddenError(`Role ${member.role} cannot purchase deals`);
    }

    // Dependent lookup using `member.orgId` from the previous await!
    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, member.orgId),
    });
    if (!org || !org.active || org.credits < cost) {
      throw new ConflictError("Insufficient active credits");
    }

    const dealId = generateUuidV7();
    const [createdDeal] = await session.db
      .insert(deals)
      .values({
        id: dealId,
        orgId: org.id,
        ownerId: member.id,
        title,
        amountCents: cost * 10_000,
      })
      .returning();

    const [updatedOrg] = await session.db
      .update(organizations)
      .set({ credits: sql`${organizations.credits} - ${cost}` })
      .where(eq(organizations.id, org.id))
      .returning();

    return { dealId, createdDeal, updatedOrg };
  }
}
```

- **Automatic IoC, Property, & Lazy `session` Discovery (`discoverFuseCoordinator` / `tryDiscoverFuseCoordinator`):**
  Resolves the active `SingleTripCoordinator` automatically with **zero `session` method parameters required**:
  1. **Any IoC-injected property on `this`** (regardless of field name—e.g., `private readonly dbContext: AppSession`, `private readonly session: AppSession`, etc.).
  2. **IoC-injected `db` or `pg` client/pool** (`private readonly db: DrizzleDb` or `private readonly pg: SingleTripPgClient`—even when `SingleTripSession` itself is never injected into the service!).
  3. **Transitive IoC-injected repositories or collaborating services** (`private readonly memberRepo: MemberRepository`—discovered up to 3 object-graph levels deep on `this`).
  4. **ECMAScript `#private` fields, IoC getters, and route-body lookups (`const session = st.getSession(c)`)**—bound lazily via `AsyncLocalStorage` on the first query when no session is visible on `this` or arguments upfront.
  5. **Direct or destructured method arguments** (`session` or `{ session }`).
- **Re-Entrant Service Composition:** If an outer `@fused` method `await`s an inner `@fused` helper/service method on the same `session`, the inner method joins the outer CTE plan rather than flushing early—executing the entire call graph in **1 wire round trip**.
- **Deterministic Memoization:** Calls to `generateUuidV7()`, `randomUUID()`, `crypto.randomUUID()`, `Date.now()`, and `new Date()` are automatically memoized so symbolic capture and hydrated replay observe identical IDs and timestamps.

### B. `"use singletrip"` Directive for Route Handlers & Standalone Functions

Where TypeScript syntax does not allow `@decorators` (standalone `async function`s, arrow functions, or inline Hono / `itty-router` / Express handlers), add `"use singletrip";` at the top of the function body or at the top of the file:

```ts
app.post("/api/orgs/debit", async (c) => {
  "use singletrip";
  const pgSession = st.getSession(c);

  const deal = await kysely
    .selectFrom("deals")
    .select(["id", "org_id", "title"])
    .where("id", "=", c.req.param("dealId"))
    .executeTakeFirst();
  if (!deal) {
    return c.json({ code: "not_found" }, 404);
  }

  const org = await kysely
    .selectFrom("organizations")
    .select(["id", "credits"])
    .where("id", "=", deal.org_id)
    .executeTakeFirst();
  if (!org || org.credits < 1) {
    return c.json({ code: "insufficient_credits" }, 409);
  }

  const updated = await kysely
    .updateTable("organizations")
    .set((eb) => ({ credits: eb("credits", "-", 1) }))
    .where("id", "=", org.id)
    .returning(["id", "credits"])
    .executeTakeFirst();

  return c.json({ deal, updated });
});
```

---

## 2. Bundler Setup (`singletrip/compiler`)

Install the optional `typescript` peer (5.7.2 or later) where the transform runs. That includes the deployed Node process when using `singletrip/register`. Enable the compiler plugin in your bundler so `@fused` and `"use singletrip"` lower to `executeCompiledFusePlan` + `fuseGuard` calls at build time:

### Vite & Vitest (`singleTripVitePlugin`)

```ts
import { singleTripVitePlugin } from "singletrip/compiler";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [singleTripVitePlugin()],
});
```

### Cloudflare Workers / `wrangler` / esbuild (`singleTripEsbuildPlugin`)

```ts
import { build } from "esbuild";
import { singleTripEsbuildPlugin } from "singletrip/compiler";

await build({
  entryPoints: ["src/worker.ts"],
  bundle: true,
  format: "esm",
  outfile: "dist/worker.js",
  plugins: [singleTripEsbuildPlugin()],
});
```

### Rollup & Programmatic Transform (`singleTripRollupPlugin` & `transformSingleTripFused`)

`singletrip/compiler` also exports `singleTripRollupPlugin(options)` for Rollup pipelines and `transformSingleTripFused(code, options)` for custom build scripts.

### Plain Node.js Without a Bundler (`singletrip/register`)

For Node.js servers, CLIs, or scripts that do **not** use Vite, esbuild, or Rollup (Node.js 22.15+ on 22.x or 23.5+ on later lines), load `singletrip/register` via `--import` (or call `registerSingleTripHooks()` programmatically):

```bash
node --import singletrip/register src/server.ts
# Also works alongside tsx or compiled .js files:
tsx --import singletrip/register src/server.ts
```

`singletrip/register` uses Node's built-in synchronous `module.registerHooks` API to transform `@fused` Stage-3 classes and `"use singletrip"` modules on import—including transpiling TypeScript Stage-3 decorators automatically so stock `node` runs `.ts` files directly with zero build step.

If a `@fused` method runs _without_ compile-time transformation (for example in an ad-hoc `tsx` CLI script), it throws `UntransformedFuseError` by default so missing bundler configuration is caught immediately; pass `@fused({ untransformed: "staged", maxStages: 3 })` to opt into automatic staged budget fallback outside the bundler.

---

## 3. How Cross-`await` Lowering Works

1. **Symbolic `CteColumnToken` Capture (`createCteRowRef`, `createCteSymbolicResult`, `createCteColumnToken`, `isCteColumnToken`, `extractCteStepId`):**
   - During capture (`0` network I/O), each query records its SQL + parameters and yields a symbolic Proxy.
   - Property reads like `member.orgId` (scalar) or `dealList.map((d) => d.ownerId)` (set) emit `CteColumnToken` sentinels that pass straight through Drizzle, Kysely, `CoalescingRepository`, or raw `pg` into `compilePgFusePlan`, which substitutes `(SELECT "_st_r0"."org_id" FROM "_st_r0" LIMIT 1)` or `SELECT "_st_r0"."owner_id" FROM "_st_r0"` (for `IN` / `= ANY`).
   - ORM-agnostic column resolution maps `fieldToColumnMap`, `SessionOptions.columnNameResolver` (e.g. `camelToSnakeCase`), and automatic SQL projection snake_case detection.
2. **Pure-Read Methods (`0` Writes):**
   - All dependent reads fuse into **1 CTE round trip**, and the original JavaScript body (including arbitrary custom helper functions, closures, and error classes) replays in memory without another driver call.
3. **Read-Guard-Write Methods (`1+` Writes):**
   - Every `if (<abortCondition>) throw/return` before a write is negated via De Morgan's laws into `FuseGuardAst` (`fuseGuard`), compiled into lazy `CASE WHEN` `_st_g*` CTEs, and gated on every `INSERT` / `UPDATE` / `DELETE` via `injectPgWriteGuardPredicate` + target-table TOCTOU `WHERE` predicate pushdown.
   - Any lazy middleware guards registered via `session.addContextGuard(...)` are automatically prepended ahead of the fused plan (`GuardRejectedError` on failure).
   - Because read CTE rows return in the same 1-RTT JSON envelope even when a guard fails (`0` writes committed), replaying your original `if` blocks throws your exact custom `Error` instance with interpolated column values (such as `` `Role ${member.role} denied` ``).

The runtime allocates a capture session before executing the method, even if a private field only reveals the database coordinator on the first query. Each transformed method invocation gets a separate memoization scope in call order for recognized calls such as `generateUuidV7()`, `Date.now()` and `new Date()`. Repeated helper calls keep their own generated values on replay, independent of how many SQL steps the optimizer shares. Keep the order of those invocations stable.

### Illustrative 1-RTT SQL Example (`DealCheckoutService.purchaseDeal`)

For the 4-`await` `DealCheckoutService.purchaseDeal` method in Section 1A, `compilePgFusePlan` lowers all dependent reads, `if (...) throw` JavaScript guards, symbolic foreign-key references (`member.orgId`, `org.id`, `member.id`), and atomic writes into **one parameterized PostgreSQL CTE statement**:

```sql
/* singletrip:fuse DealCheckoutService.purchaseDeal */
WITH
  -- 1. First await: memberRepo.findById(actorId)
  "_st_r0" AS (
    SELECT "id", "org_id", "email", "role"
    FROM "members"
    WHERE "members"."id" = $1
    LIMIT 1
  ),

  -- 2. Lowered from `if (!member) throw new UnauthorizedError()`
  "_st_g0" AS (
    SELECT (EXISTS(SELECT 1 FROM "_st_r0")) AS "ok"
  ),

  -- 3. Lowered from `if (member.role !== "admin") throw new ForbiddenError(...)`
  "_st_g1" AS (
    SELECT CASE
      WHEN "_st_g0"."ok"
      THEN (EXISTS(SELECT 1 FROM "_st_r0" WHERE "_st_r0"."role" = $2))
      ELSE false
    END AS "ok"
    FROM "_st_g0"
  ),

  -- 4. Second await: dependent lookup substituting symbolic `member.orgId` token!
  "_st_r1" AS (
    SELECT "id", "name", "active", "credits", "revenue_cents"
    FROM "organizations"
    WHERE "organizations"."id" = (SELECT "_st_r0"."org_id" FROM "_st_r0" LIMIT 1)
    LIMIT 1
  ),

  -- 5. De Morgan negation of `if (!org || !org.active || org.credits < cost)`
  "_st_g2" AS (
    SELECT CASE
      WHEN "_st_g1"."ok"
      THEN (
        EXISTS(SELECT 1 FROM "_st_r1")
        AND EXISTS(SELECT 1 FROM "_st_r1" WHERE "_st_r1"."active" IS TRUE)
        AND EXISTS(SELECT 1 FROM "_st_r1" WHERE "_st_r1"."credits" >= $3)
      )
      ELSE false
    END AS "ok"
    FROM "_st_g1"
  ),

  "_st_guard_summary" AS (
    SELECT (SELECT "ok" FROM "_st_g2") AS "all_passed"
  ),

  -- 6. Third await: INSERT gated on _st_guard_summary.all_passed (One-Time Filter)
  --    Notice `VALUES (...)` is rewritten to `SELECT ... WHERE (SELECT "all_passed" ...)`
  "_st_w2" AS (
    INSERT INTO "deals" ("id", "org_id", "owner_id", "title", "amount_cents")
    SELECT
      $4,
      (SELECT "_st_r1"."id" FROM "_st_r1" LIMIT 1),
      (SELECT "_st_r0"."id" FROM "_st_r0" LIMIT 1),
      $5,
      $6
    WHERE (SELECT "all_passed" FROM "_st_guard_summary")
    RETURNING "id", "org_id", "owner_id", "title", "amount_cents", "created_at"
  ),

  -- 7. Fourth await: UPDATE gated on _st_guard_summary.all_passed PLUS automatic
  --    TOCTOU target-table predicate pushdown ("active" IS TRUE AND "credits" >= $8)!
  "_st_w3" AS (
    UPDATE "organizations"
    SET "credits" = "organizations"."credits" - $7
    WHERE ("organizations"."id" = (SELECT "_st_r1"."id" FROM "_st_r1" LIMIT 1))
      AND (
        (SELECT "all_passed" FROM "_st_guard_summary")
        AND (true AND "organizations"."active" IS TRUE AND "organizations"."credits" >= $8)
      )
    RETURNING "id", "name", "active", "credits", "revenue_cents"
  )
SELECT
  (SELECT "all_passed" FROM "_st_guard_summary") AS "ok",
  json_build_array(
    (SELECT "ok" FROM "_st_g0"),
    (SELECT "ok" FROM "_st_g1"),
    (SELECT "ok" FROM "_st_g2")
  ) AS "guards",
  COALESCE(to_json(ARRAY(... FROM "_st_r0" AS "_st_row0")), '[]'::json) AS "s0",
  COALESCE(to_json(ARRAY(... FROM "_st_r1" AS "_st_row1")), '[]'::json) AS "s1",
  COALESCE(to_json(ARRAY(... FROM "_st_w2" AS "_st_row2")), '[]'::json) AS "s2",
  COALESCE(to_json(ARRAY(... FROM "_st_w3" AS "_st_row3")), '[]'::json) AS "s3"
-- Bind params: [actorId, "admin", cost, dealId, title, cost * 10000, cost, cost]
```

The final result projections above are abbreviated. Proxied queries carry [field types and text values](./architecture.md) for per-caller decoding.

#### Set-Token `.map()` Lowering Example

When a downstream query filters by an array projected from an upstream read (`const ownerIds = dealRows.map((d) => d.ownerId)` passed to `inArray(members.id, ownerIds)` or `memberRepo.findMany(ownerIds)`), `compilePgFusePlan` substitutes a set subquery directly:

```sql
WITH
  "_st_r0" AS (
    SELECT "id", "owner_id", "title" FROM "deals" WHERE "deals"."org_id" = $1
  ),
  "_st_r1" AS (
    SELECT "id", "email", "role"
    FROM "members"
    WHERE "members"."id" IN (SELECT "_st_r0"."owner_id" FROM "_st_r0")
  )
SELECT true AS "ok", '[]'::json AS "guards", ...
```

---

## 4. Safety Rails & Multi-Stage Splitting (`@fused({ maxStages: 2 })`)

By default (`maxStages: 1`), `singletrip/compiler` throws a compile-time `UnfusableBarrierError` if:

- A non-SQL async call (`fetch`, `crypto.subtle.*`, `argon2`, `bcrypt`, `stripe`, or `/* @singletrip-barrier */`) precedes a database write.
- A database `SELECT` appears _after_ a mutation (which would otherwise read PostgreSQL's pre-statement MVCC snapshot instead of `.returning()`).
- An `if (...)` guard before a write passes a database row into an opaque non-SQL JavaScript function.

When an endpoint legitimately spans a non-SQL async step between reading and writing (e.g. WebCrypto digest or password hash verification), annotate `@fused({ maxStages: 2 })` (or `"use singletrip: maxStages=2"`): the compiler automatically splits Stage 1 (`RTT #1`) and Stage 2 (`RTT #2` via `withAdditionalBudget` with `allowanceReason: "fused:stage-2"`).

### Declaring an async boundary

The classifier recognizes common database methods and some external APIs by syntax. An unknown awaited helper is assumed replayable to support nested services. Inspect `transformSingleTripFused(source, options).diagnostics` for the source file, one-based line and warning. Diagnostics do not log automatically or change execution. An unmarked side effect can run during both passes.

This excerpt runs the marked helper once after the first row is hydrated. The containing function starts with `"use singletrip: maxStages=2"`.

```ts
const deal = await session.db.query.deals.findFirst({
  where: eq(deals.id, dealId),
});
/* @singletrip-barrier */
const title = await makeTitle(deal?.title ?? "");
await session.db.update(deals).set({ title }).where(eq(deals.id, dealId));
```

The marker can also go immediately before `await` or between `await` and the helper. The two stages are separate database statements. Work in stage one can persist if the external step or stage two fails. See `tests/integration/cross-await-fused.test.ts` for a checked example with a helper invocation counter.
