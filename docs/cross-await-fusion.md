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
import type { DrizzlePgSession } from "singletrip/drizzle";

type AppSession = DrizzlePgSession<typeof crmSchema>;

@fused
export class DealCheckoutService {
  public async purchaseDeal(
    session: AppSession,
    actorId: string,
    cost: number,
    title: string,
  ) {
    const memberRepo = /* @singletrip-replayable */ new MemberRepository(session);
    const member = await /* @singletrip-replayable */ memberRepo.findById(actorId);
    if (!member) {
      throw /* @singletrip-replayable */ new UnauthorizedError();
    }
    if (member.role !== "admin") {
      throw /* @singletrip-replayable */ new ForbiddenError(
        `Role ${member.role} cannot purchase deals`,
      );
    }

    // Dependent lookup using `member.orgId` from the previous await!
    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, member.orgId),
    });
    if (!org || !org.active || org.credits < cost) {
      throw /* @singletrip-replayable */ new ConflictError("Insufficient active credits");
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
  4. **ECMAScript `#private` fields, IoC getters, and route-body lookups (`const session = /* @singletrip-replayable */ st.getSession(c)`)**—bound lazily via `AsyncLocalStorage` on the first query when no session is visible on `this` or arguments upfront.
  5. **Direct or destructured method arguments** (`session` or `{ session }`).
- **Nested services.** An inner single-stage method on the same coordinator can join the outer plan if it has no barrier. Mark each audited call site, for example `await /* @singletrip-replayable */ this.members.load(session, id)`. The compiler cannot infer the effects of another service.
- **Deterministic Memoization:** Calls to `generateUuidV7()` imported from `singletrip`, `randomUUID()` imported from `node:crypto` or `crypto`, global `crypto.randomUUID()`, `Date.now()`, and `new Date()` are automatically memoized so symbolic capture and hydrated replay observe identical IDs and timestamps.

### B. `"use singletrip"` Directive for Route Handlers & Standalone Functions

Where TypeScript syntax does not allow `@decorators` (standalone `async function`s, arrow functions, or inline Hono / `itty-router` / Express handlers), place `"use singletrip";` first in a block body. A module-level directive also opts in its top-level async functions. Keep the HTTP response outside the transformed function. In this example `kyselyForRequest(c)` returns Kysely bound to the current session’s pool.

```ts
import type { Kysely } from "kysely";

async function debitForRoute(kysely: Kysely<Database>, dealId: string) {
  "use singletrip";

  const deal = await kysely
    .selectFrom("deals")
    .select(["id", "org_id", "title"])
    .where("id", "=", dealId)
    .executeTakeFirst();
  if (!deal) {
    return { code: "not_found" } as const;
  }

  const org = await kysely
    .selectFrom("organizations")
    .select(["id", "credits"])
    .where("id", "=", deal.org_id)
    .executeTakeFirst();
  if (!org || org.credits < 1) {
    return { code: "insufficient_credits" } as const;
  }

  const updated = await kysely
    .updateTable("organizations")
    .set((eb) => ({ credits: eb("credits", "-", 1) }))
    .where("id", "=", org.id)
    .returning(["id", "credits"])
    .executeTakeFirst();

  return { deal, updated };
}

app.post("/api/orgs/debit", async (c) => {
  const result = await debitForRoute(kyselyForRequest(c), c.req.param("dealId"));
  if ("code" in result) {
    return c.json(result, result.code === "not_found" ? 404 : 409);
  }
  return c.json(result);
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
   - Supported dependent reads share a database call. The method replays in memory with the returned rows. Calls inside a transformed function must follow the replay rules below.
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

  -- 2. Lowered from `if (!member) throw /* @singletrip-replayable */ new UnauthorizedError()`
  "_st_g0" AS (
    SELECT (EXISTS(SELECT 1 FROM "_st_r0")) AS "ok"
  ),

  -- 3. Lowered from `if (member.role !== "admin") throw /* @singletrip-replayable */ new ForbiddenError(...)`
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

## 4. Checking calls before replay

**Breaking change for fused code.** The compiler used to issue a warning and assume that unknown awaits were safe. Now `transformSingleTripFused` throws `UnfusableBarrierError` with the original file and one-based source line. The Node preload, Vite, Rollup and esbuild enforce the same rule. A larger stage budget does not silence this error.

Choose based on what a call actually does.

| Call                                                               | How to write it                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Supported database operation                                       | Use a directly awaited or returned query. The compiler recognizes the database call chain.        |
| Deterministic helper, including a nested fused service             | Place `/* @singletrip-replayable */` immediately before the call. It may run twice.               |
| External effect, including logs, a network call or a queue publish | Keep it outside the transformed function or use a separate `/* @singletrip-barrier */` statement. |
| Unknown constructor, tag, method, optional call or callback        | Inspect its behavior. Mark the individual invocation only when repeating it is safe.              |

### Explicit permission to replay

```ts
import type { PgSingleTripSession } from "singletrip/pg";

async function loadLabel(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const label = await /* @singletrip-replayable */ formatId(id);
  const result = await session.db.query("SELECT name FROM projects WHERE id = $1", [id]);
  return { label, rows: result.rows };
}
```

Here `formatId` must be safe to repeat and must accept its inputs in both passes. The marker is a promise from the author. It neither caches a result nor proves purity. It can also precede `await` or a statement whose sole expression or single initializer is that call. Only an exact block comment counts. Preserve comments until the transform has run.

A marker on `wrap(send())` only covers `wrap`. The compiler still checks `send()`. It checks ordinary synchronous statements, implicit returns, arrow bodies, template tags and arguments inside database calls and `Promise.all`. Avoid broad annotations. Prefer extracting effects from the function.

### Run external work once

```ts
import { eq } from "drizzle-orm";
import type { DrizzlePgSession } from "singletrip/drizzle";

type AppSession = DrizzlePgSession<typeof crmSchema>;

async function renameDeal(session: AppSession, dealId: string) {
  "use singletrip: maxStages=2";
  const deal = await session.db.query.deals.findFirst({
    where: eq(deals.id, dealId),
  });
  if (!deal) throw new Error("Missing deal");

  /* @singletrip-barrier */
  const title = await makeTitle(deal.title);
  return session.db.update(deals).set({ title }).where(eq(deals.id, dealId));
}
```

The first stage hydrates the row. The barrier calls `makeTitle` once per method invocation. The second stage spends a named allowance (`fused:stage-2`). The stages are separate statements. Work in stage one can persist if a later step fails. A barrier after the last query can use the default one-trip budget. Do not mix a database operation into the barrier statement. Keep barriers in the outermost workflow. Generated code calls `assertStandaloneFusePlan` before the first statement of a function with a barrier or multiple stages. During capture or replay this throws `UnfusableBarrierError` before running the nested workflow. This includes barrier-only functions and calls using a different coordinator. A replay-time rejection can occur after the outer SQL has executed. A barrier does not guarantee delivery across retries.

Use the marker before the statement, immediately before `await`, or between `await` and the helper. Apply it explicitly to calls such as `fetch` and `crypto.subtle.digest`. If a privileged side effect comes first, verify context guards eagerly before performing it.

### Receiver types and local state

The compiler uses the TypeScript checker to trace declarations in the transformed file. It follows named imports, local type aliases, typed parameters and class fields, immutable aliases and destructured `db` bindings. It recognizes the following origins.

| Declaration                                                        | Supported use                                                   |
| ------------------------------------------------------------------ | --------------------------------------------------------------- |
| `PgSingleTripSession` or `SingleTripPgClient` from `singletrip/pg` | `request.db.query(...)` or `client.query(...)`                  |
| `DrizzlePgSession` from `singletrip/drizzle`                       | `request.db.select()`, relational lookups and mutation builders |
| `Kysely` from `kysely`                                             | Query builders on a Kysely instance wired to the session's pool |

A local `const` initialized by a direct import of `createPgSession`, `createDrizzlePgSession` or `withDrizzle` can also establish the receiver type. Create the session outside fusion. The transform does not load a project or resolve arbitrary re-exports. Plain JavaScript parameters, union types, casts, unrelated packages and local lookalikes do not establish origin. Run the transform before stripping types and comments. Type annotations must accurately describe the actual runtime values. Never mark plain driver calls as replayable. Move those calls outside fusion or use the session proxy.

Custom repository methods require a separate audit even if they are named `findById`. A marked helper can contain hidden effects. Keep logging, notifications and updates to shared state outside these helpers.

Assignments, increments, decrements, destructuring and loop targets must write to mutable locals created in the same function and stage. Property and element writes and `delete` fail even through aliases. A call marker cannot authorize a mutation in an argument. Put an intentional effect in a top-level barrier statement or move it after the workflow.

```ts
import type { PgSingleTripSession } from "singletrip/pg";

async function countRows(request: PgSingleTripSession) {
  "use singletrip";
  const result = await request.db.query("SELECT id FROM projects");
  let count = 0;
  for (const row of result.rows) {
    if (row.id) count++;
  }
  /* @singletrip-barrier */ metrics.record(count);
  return count;
}
```

### Other recognized calls

- Standard conversions, selected `Math` methods, common error constructors and memoized identity and time calls are recognized. Shadowing a built-in with a parameter or a local variable removes that exemption.
- Import SQL helpers directly by name. Within database calls the transform recognizes common predicates such as `eq` from `drizzle-orm`, the `sql` tag from `drizzle-orm` or `kysely`, and `pgSql` from `singletrip/pg`.
- Inline `map` and `filter` projections are recognized on array literals and `const` bindings initialized with an array literal or an awaited database query. The compiler checks the callback body too. Other receivers and named callbacks require an explicit replay decision.

Keep database work unconditional. Use direct calls or literal `Promise.all` lists of the same operation kind. Hoist generated IDs and timestamps out of callbacks and guards. Read mutation results through `RETURNING`. A subsequent read requires a new stage. Dynamic query text is conservatively treated as a possible write for stage planning. An opaque guard before a mutation still needs SQL-compatible comparisons or a separate stage, even when the helper itself is replayable.

See `tests/unit/replay-safety.test.ts` for rejected examples and `tests/integration/pg-result-equivalence.test.ts` for observed invocation counts and dispatches.
