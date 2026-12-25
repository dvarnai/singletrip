# Optional compiler-assisted cross-`await` fusion

**`@fused` is an experimental, advanced feature.** Start with the [runtime decision table](./semantic-contract.md#the-session-api). Independent reads, context guards, direct writes, explicit mutation plans and opted-in write batches all work on an ordinary session without a transform.

## When compilation helps

Suppose `getOrg(deal.orgId)` needs a field from `await getDeal(dealId)`. At runtime, the second query starts after the first trip finishes. A [join or subquery](./eliminating-waterfalls.md#3-dependent-lookups) can express that relationship in one statement. Choose the compiler if keeping the two repository calls and the intervening JavaScript checks makes the workflow easier to maintain.

The compiler can pass supported row fields between queries and translate supported checks into SQL. It requires a transform and replay-safe code. The same one-trip default applies. A later stage can see a fresh snapshot and needs an explicit allowance. A failure there cannot roll back an earlier stage.

## Do I need `session.mutate` inside `@fused`?

**No.** In a compiled workflow, use ordinary supported queries on the same session. For example, `purchaseDeal` below reads a member and an organization, checks their fields and calls `session.db.insert` and `session.db.update` directly. The compiler turns supported early exits into SQL guards. When the guards pass, the writes execute once in the same statement. Pending context guards join the plan automatically.

Use `session.mutate({ guards, steps })` inside a compiled workflow if you already have named checks and steps. SingleTrip captures it as a write in the current stage. Put its guards before the first write because they apply to the entire stage.

[Automatic write batching](./mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes) and [pre-write snapshot reads](./eliminating-waterfalls.md#read-the-pre-write-snapshot) are independent runtime options. They do not enable fusion or relax replay checks. A sibling table scan sees the old snapshot. Use `RETURNING` to observe changed values.

Wait for the compiled call to finish before starting unrelated queries on its session. During capture or replay, calls from outside the active workflow fail with `UnfusableBarrierError`. Helpers invoked inside the workflow still join its stage.

## What enables fusion

1. **Opt in** with `@fused` on a class or method, or `"use singletrip"` in a function or module. Both select code for the same compiler.
2. **Run the transform** with a bundler plugin, a custom build script or `node --import singletrip/register`. The Node hook compiles on import, even without a separate build step.
3. **Keep replay safe.** The runtime captures queries with symbolic rows, executes the SQL once per reached stage and replays JavaScript with real rows. Application code can run twice. Use a fresh request-scoped session and keep I/O, logging, counters and other effects outside the stage.

The compiler supports typed session queries across Drizzle, Kysely, raw `pg` and supported repository methods. If a dependency cannot be expressed safely in one stage, restructure it or explicitly allow a stage boundary.

Use the [compilation report](./debugging-and-sourcemaps.md#compilation-report) to check which functions transformed. Use [`session.inspectPlan()`](./debugging-and-sourcemaps.md#inspect-a-request) after running them to see actual dispatched stages. A `fused` attempt groups checks, unique steps and duplicate callers. Capture and replay share the dispatch. A rejected build or a zero-query branch creates no database trip. A completed dispatch does not rule out a later replay error.

## 1. Choose where to opt in

### A. Stage-3 `@fused` Class & Method Decorator

Decorate individual `async` service methods—or an entire service `class`—with `@fused` from `singletrip`:

```ts
import { eq, sql } from "drizzle-orm";
import { fused, generateUuidV7, replayable } from "singletrip";
import { DrizzleTableRepository } from "singletrip/drizzle";
import type { DrizzlePgSession, PgMutationStepFactory } from "singletrip/drizzle";

type AppSession = DrizzlePgSession<typeof crmSchema>;
class UnauthorizedError extends Error {}
class ForbiddenError extends Error {}
class ConflictError extends Error {}

@replayable
class MemberRepository extends DrizzleTableRepository<
  typeof members,
  typeof members.id,
  AppSession["db"],
  PgMutationStepFactory
> {
  constructor(session: AppSession) {
    super({
      session,
      name: "members",
      table: members,
      idColumn: members.id,
      extractId: (row) => row.id,
    });
  }
}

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
  4. **ECMAScript `#private` fields, IoC getters, and route-body lookups (`const session = /* @singletrip-replayable */ st.getSession(c)`)**—bound lazily via `AsyncLocalStorage` on the first query when no session is visible on `this` or arguments upfront.
  5. **Direct or destructured method arguments** (`session` or `{ session }`).
- **Nested services.** An inner straight-line method on the same coordinator can join the outer plan when it has a single stage and no barrier. Forward row fields unchanged. Computing on a symbolic argument in a nested plan fails before dispatch. Keep default parameters, rest arguments, array destructuring, dynamic keys and destructured counts on the outer workflow. Declare the method replayable after auditing it, or mark the call site, for example `await /* @singletrip-replayable */ this.members.load(session, id)`. The compiler cannot infer the effects of another service.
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

### Which functions are compiled?

- A method decorator selects that async method. A class decorator covers its async methods and directly initialized async fields, including arrows. Under a class or module opt-in, a concise async arrow can return a recognized query directly, with or without `await`. Use a block for other expressions, including a `Promise.all` batch. For just one field, put the directive in the block. The Stage 3 decorator itself belongs on a method or class.
- A directive must be the **first statement** of the module or function body. Local directives work in async declarations, expressions, arrows and object methods. A module directive selects top-level functions, async bindings, class members, directly assigned object methods and default exports. Give an inline callback its own directive. Declare collaborating workflows separately so the compiler can patch each body independently.
- Class and module opt-ins leave synchronous helpers alone. A method marked `@barrier` or `@replayable` stays a helper under inherited fusion. Explicit opt-ins on synchronous methods, generators, missing implementations or unsupported declarations fail. A module or class opt-in with no async targets also fails.
- Use `"use singletrip: maxStages=2"` or `@fused({ maxStages: 2 })` for an explicit stage limit. Use a positive integer literal. Spreads, dynamic options, conflicting limits, misplaced or malformed directives and nested opt-ins produce an error at the original file and line.
- Import `fused` as a runtime value. A type-only import or re-export cannot supply the decorator. Check the source path and project mappings if a local import fails to resolve. An unrelated package’s decorator does not opt a function in.
- These checks apply to source that reaches the transform. Files excluded by the bundler or loader, stripped decorators, or a missing plugin can prevent compilation. Directives and class field arrows have no independent runtime fallback. Audit entrypoints with the [compilation report](./debugging-and-sourcemaps.md#compilation-report) and verify actual trips in tests.

### Raw SQL without an ORM

Use a typed `PgSingleTripSession` or `SingleTripPgClient`. This example passes a field from the first result as a bound parameter to the second query. Both reads execute in one PostgreSQL statement. A plain driver client bypasses capture. Keep it outside fusion. The [SingleTrip fusion skill](../.agents/skills/singletrip-fusion/SKILL.md) includes a guarded raw update and guidance on splitting a workflow.

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function loadProjectTeam(session: PgSingleTripSession, projectId: string) {
  "use singletrip";
  const [project] = (
    await session.db.query<{ team_id: string }>(
      "SELECT team_id FROM projects WHERE id = $1",
      [projectId],
    )
  ).rows;
  if (!project) {
    return null;
  }
  const team = await session.db.query<{ name: string }>(
    "SELECT name FROM teams WHERE id = $1",
    [project.team_id],
  );
  return team.rows[0] ?? null;
}
```

For a runtime-only alternative, follow the relationship with a [join or subquery](./eliminating-waterfalls.md#3-dependent-lookups).

Keep SQL text in a literal or a `const` string. The compiler follows string aliases and recognizes a plain `{ text, values }` configuration when the object stays local and is only passed to query calls. A mutable, shared or dynamically assembled configuration is treated as a possible write. Use the promise overload of `query`. Pass parameters as an array literal, a local array or a clearly typed array or tuple. A driver callback could run during both passes.

On a session-bound Drizzle database, direct ``db.execute(sql`SELECT 1 AS n`)`` also preserves the raw result’s `rows` and `rowCount`. Import `sql` from `drizzle-orm`. Only a complete static template is inferred for `execute`. An interpolation could introduce an arbitrary SQL fragment. Prefer parameterized raw `query` or a typed builder when inputs vary.

### Kysely with dependent reads and a write

Connect Kysely to [the request session's pool](./api.md#kysely-and-raw-sql). In this example the organization lookup needs `deal.org_id` from a preceding `await`. The guard checks the balance before the debit. Check `updated` to determine whether the update affected a row.

```ts
import type { Kysely } from "kysely";

async function kyselyDebitWithDirective(
  kysely: Kysely<KyselyDb>,
  dealId: string,
  cost: number,
) {
  "use singletrip";
  const deal = await kysely
    .selectFrom("deals")
    .select(["id", "org_id", "title"])
    .where("id", "=", dealId)
    .executeTakeFirst();
  if (!deal) {
    return { ok: false as const, reason: "missing_deal" as const };
  }

  const org = await kysely
    .selectFrom("organizations")
    .select(["id", "credits"])
    .where("id", "=", deal.org_id)
    .executeTakeFirst();
  if (!org || org.credits < cost) {
    return { ok: false as const, reason: "insufficient_credits" as const };
  }

  const updated = await kysely
    .updateTable("organizations")
    .set((eb) => ({ credits: eb("credits", "-", cost) }))
    .where("id", "=", org.id)
    .returning(["id", "credits"])
    .executeTakeFirst();

  return { ok: true as const, dealTitle: deal.title, updated };
}
```

## 2. Compiler setup (`singletrip/compiler`)

Install the optional `typescript` peer (5.7.2 or later) wherever the transform runs. For a build-time transform, enable one of the plugins below. For [Node.js without a bundler](#plain-nodejs-without-a-bundler-singletripregister), install TypeScript in the deployed process and load the import hook.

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

Without the transform, `"use singletrip"` has no effect and an untransformed `@fused` method throws `UntransformedFuseError` by default. The explicit `@fused({ untransformed: "staged", maxStages: 3 })` fallback runs the original method with additional trip allowance. Sequential queries can then make separate database calls.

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
   - Because read CTE rows return in the same 1-RTT result even when a guard fails (the guard prevents changes to target rows, though statement triggers can still run), replaying your original `if` blocks throws your exact custom `Error` instance with interpolated column values (such as `` `Role ${member.role} denied` ``).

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
  (SELECT json_build_object('names', ..., 'types', ...)::text || chr(10)
          || coalesce(string_agg(ROW(r.*)::text, ''), '')
     FROM "_st_r0" r) AS "s0",
  CASE WHEN (SELECT "ok" FROM "_st_g1")
    THEN json_build_object('names', ..., 'types', ...,
      'rows', ARRAY(SELECT ROW(r.*)::text FROM "_st_r1" r))
    ELSE '[]'::json END AS "s1",
  json_build_object('names', ..., 'types', ...,
    'rows', ARRAY(SELECT ROW(r.*)::text FROM "_st_w2" r)) AS "s2",
  json_build_object('names', ..., 'types', ...,
    'rows', ARRAY(SELECT ROW(r.*)::text FROM "_st_w3" r)) AS "s3"
-- Bind params: [actorId, "admin", cost, dealId, title, cost * 10000, cost, cost]
```

The final projections abbreviate the name and type subqueries. Typed steps read their bound CTEs directly. Ungated steps use a text stream and gated steps use JSON. Proxied queries carry [field types and text values](./architecture.md) for per-caller decoding.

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

**Unverified calls fail compilation.** If the compiler cannot establish that a call is safe to replay, `transformSingleTripFused` throws `UnfusableBarrierError` with the original file and one-based source line. The Node preload, Vite, Rollup and esbuild enforce the same rule. A larger stage budget does not silence this error.

### When to declare a method

A typed session query already carries a database contract. SingleTrip captures it as a plan step and supplies its result on replay. The JavaScript surrounding it may still execute twice. A method that sends a notification after a query needs different handling from one that just returns the query.

| Method behavior                                               | Declaration                     | Comment fallback on a call                          |
| ------------------------------------------------------------- | ------------------------------- | --------------------------------------------------- |
| Recognized query or inferred repository method                | None                            | None                                                |
| Deterministic helper or audited repository read               | `@replayable`                   | `/* @singletrip-replayable */`                      |
| Audited helper that captures mutations                        | `@replayable({ writes: true })` | `/* @singletrip-replayable write */`                |
| Network, logging or another effect outside capture and replay | `@barrier`                      | `/* @singletrip-barrier */` on a separate statement |

Import these Stage 3 decorators from `singletrip`. In this example the compiler infers both the stock lookup and the update from their implementations. The write checks availability in SQL, so a concurrent reservation cannot take the last unit twice. A trailing barrier receives the actual returned IDs and sends a notice only for a successful change.

```ts
import { barrier, fused } from "singletrip";
import type { PgSingleTripSession } from "singletrip/pg";

class Inventory {
  constructor(private readonly request: PgSingleTripSession) {}

  stock(id: string) {
    return this.request.db.query<{ available: number }>(
      "SELECT available FROM stock WHERE id = $1",
      [id],
    );
  }

  async claim(id: string) {
    const changed = await this.request.db.query<{ id: string }>(
      "UPDATE stock SET available = available - 1 WHERE id = $1 AND available > 0 RETURNING id",
      [id],
    );
    return changed.rows;
  }
}

class ReservationWorkflow {
  constructor(
    private readonly inventory: Inventory,
    private readonly notify: (id: string) => Promise<void>,
  ) {}

  @barrier
  async confirm(rows: readonly { id: string }[]) {
    if (rows[0]) {
      await this.notify(rows[0].id);
    }
  }

  @fused
  async reserve(id: string) {
    const before = await this.inventory.stock(id);
    const changed = await this.inventory.claim(id);
    await this.confirm(changed);
    return { before: before.rows, changed };
  }
}
```

The query and update share a snapshot and one trip. A notification failure happens after the database statement. A retry can invoke the notification again. Use an idempotency key or a transactional outbox when delivery matters.

### What the compiler can infer

The compiler inspects the full body of a visible concrete method. A method can return a recognized query directly, await several unconditional reads, or perform one write and return its result. The inventory update above uses a local variable and returns `changed.rows`. Its caller still gets write guards, snapshot checks and barrier checks. Supported receivers include `this.request.db` on a typed `PgSingleTripSession` or `DrizzlePgSession`.

- A method can delegate to another visible query method. The compiler follows the chain and checks each body. A literal `Promise.all([this.stock(), this.prices()])` can combine reads and return the tuple. Recursive delegation, mixed reads and writes, and multiple writes in a single wrapper stop inference. Expose those operations to the workflow.
- A simple Kysely chain can end with `.execute()` or `.executeTakeFirst()`. Use literal selections, data values and simple predicates. Keep expression-builder callbacks in the outer workflow where the compiler can inspect the bindings.
- Use `const` for query text, receiver aliases, parameters and intermediate results. You can destructure `const { rows: [member] } = await db.query(...)` and pass `member?.org_id` into a later read. Use a unique lookup or a deterministic `ORDER BY … LIMIT 1` for a scalar dependency. Pass raw query parameters as an array literal or a local `const` array so the second argument is distinguishable from a callback.
- Return a row, a column, a simple result object or an array of one column such as `rows.map(row => row.id)`. The compiler tracks direct column projections from known query results. For a boolean projection, `if (!enabled)` tests the actual value. Use explicit comparisons for text and numeric columns. For a known list, `if (ids.length === 0) return null` can guard a write in SQL. Other lengths, ambiguous projections and list truthiness require a separate stage before a write.
- Default arguments, branching, unknown callbacks, dynamic indices, conversions and constructing a session inside a method stop inference. Use plain data fields. Move getters and callback work outside capture when they can have effects.

A SQL-looking method name alone grants no permission. Calling a plain driver, sending mail or changing application state during capture can have lasting effects. Keep these out of replayable helpers. The compiler relies on accurate runtime types, ordinary data properties and the implementation it can see. Avoid side-effecting getters, proxies and runtime substitutions.

### Guards before writes

Put a top-level `if` with a direct `return` or `throw` before the first write. During capture, a read supplies a symbolic row. A comparison performed on that placeholder can have a different JavaScript value from the comparison on the real row. SingleTrip tracks the original expression and emits a SQL guard for supported checks.

| Condition                       | How to keep it in one trip                                                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing row or disabled boolean | Check `if (!account)` first, then `if (!account.active)`. A destructured or renamed field also works.                                                                                                      |
| A decision saved in a local     | Use a `const` comparison such as `const closed = account.state === "closed"` followed by `if (closed) return null`. Combine supported comparisons with `!`, `&&` and `\|\|`.                               |
| Empty or nonempty results       | Keep a reference to the raw result or rows. Checks such as `r.rowCount < 1`, `rows.length === 0` or `rows.length >= 1` use SQL existence tests. An alias like `const { length } = rows` retains that link. |
| A specific number of rows       | Project `COUNT(*)::int AS n` in the query and compare the returned field. Capture cannot infer the actual list length from its symbolic row.                                                               |

If the compiler cannot preserve the check in SQL, the default one-stage plan fails. For example, an arbitrary helper applied to a field, a mutable decision or a count destructured directly from an unnamed result can require real rows. Use `maxStages: 2` to hydrate the read, evaluate the guard and dispatch the write only if allowed. A denial then costs one trip and success costs two. Push concurrency-sensitive predicates into the write itself. A separate read can become stale before the next stage.

A read after a write needs a fresh snapshot. Prefer the changed row from `RETURNING`. A guard on that result alone needs no additional database trip. A subsequent query needs another stage. An external barrier before a write requires explicit stage capacity even if no query precedes the barrier. A trailing barrier adds no database trip. The stage limit is a ceiling.

### Declaring a helper

- `@replayable` and `@replayable()` mark a deterministic method. For an audited write use `@replayable({ writes: true })`. The option must be a literal boolean on a method. Use the same session throughout the workflow. Review the entire implementation, including callbacks, because the decorator is your assertion that executing the JavaScript twice is safe.
- `@barrier` and `@barrier()` mark a method that executes once when reached outside replay. Use a separate top-level call, assignment to a new local, or return. Await asynchronous effects. Hoist queries and other helpers out of its arguments. The runtime rejects calls to the decorated method during capture or replay, including indirect calls.
- A method with its own contract keeps its original body inside a class decorated with `@fused`. A barrier method cannot itself be a fused workflow. Use one replay contract per declaration.
- The compiler follows named imports, including aliases, and namespace imports of the decorators from `singletrip`. It resolves method declarations through typed parameters, fields, constructor parameter properties, immutable aliases and concrete classes imported from project TypeScript modules. Use the standard Stage 3 decorator transform and run the plugin before erasing types or decorators. `singletrip/register` also transpiles TypeScript modules containing only these decorators.

### Comment fallback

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

Pass the real source path or file URL as `fileName` in custom transforms. The resolver uses the entry file’s nearest `tsconfig.json`, including local `extends`, `baseUrl` and `paths`. It follows named, default, namespace and unambiguous star re-exports in project TypeScript sources. It reads only the requested modules without evaluating them. Aliases used at runtime still need a matching resolver in your bundler or Node setup.

A typed dependency object can carry a concrete repository or session through an interface, type literal, constructor property or nested destructuring. For example, with `interface Services { readonly stock: Inventory }`, a parameter `{ stock }: Services` lets the compiler inspect `stock.claim(id)`. Inherited fields, concrete or default generic arguments, unshadowed `Readonly<T>` and literal keys such as `services["stock"].claim(id)` are supported when the receiver is unambiguous. A dynamic key, competing base declarations or a method signature alone cannot establish the implementation. Keep fields as plain data properties. Ambiguous star exports, unresolved cycles, getters, declaration-only classes and computed fields cannot establish a trusted origin.

| Declaration                                                                             | Supported use                                                                                                                                                 |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PgSingleTripSession` or `SingleTripPgClient` from `singletrip/pg`                      | `request.db.query(...)` or `client.query(...)`                                                                                                                |
| `DrizzlePgSession` from `singletrip/drizzle`                                            | `request.db.select()`, relational lookups and mutation builders                                                                                               |
| `Kysely` from `kysely`                                                                  | Query builders on a Kysely instance wired to the session's pool                                                                                               |
| `SingleTripSession<TDb>` from `singletrip`                                              | `mutate(plan)` and the operations of a recognized `TDb`                                                                                                       |
| `NodePgDatabase` from `drizzle-orm/node-postgres` and `PgPoolLike` from `singletrip/pg` | Inject the session's database or its `asPgPool()` facade. The generated `FuseRuntimeHelper.requireBound` check rejects unbound clients before the query runs. |

Create the session outside fusion. The compiler traces `const` results of `createPgSession`, `createDrizzlePgSession` and `withDrizzle`, plus `.session` on managed results of `openPgPoolSession`, `openDrizzlePgPoolSession` and `openHyperdriveSession`. The resolver skips dependency implementations in `node_modules` and declaration files. Plain JavaScript parameters, union types, casts, unrelated packages and local lookalikes cannot establish origin. Run the transform before stripping types and comments. Keep types accurate and plain driver calls outside fusion.

### Auditing application code

An empty, undecorated subclass of global `Error` inherits its constructor. For a class with additional behavior, use `@replayable` on the class after auditing its constructor, field initializers and base class. You can also use the `/* @singletrip-replayable */` declaration comment. On a direct subclass of `CoalescingRepository` or `DrizzleTableRepository` the class contract covers inherited `findById` and `findByIds`, including on an injected repository. Audit the loader as well. Overrides and custom methods are checked individually. For a subclass of `CoalescingRepository<Row, Id, AppSession>`, the third type argument identifies the inherited `this.session` in a visible query method. Omitting that argument or shadowing the field with a getter loses that evidence. Keep logging, notifications and updates to shared state outside audited code.

Prefer `@replayable({ writes: true })` for mutation methods. Use `await /* @singletrip-replayable write */ applyChanges(input)` for a deterministic helper without a visible method declaration. Typed `session.mutate(plan)` is a write automatically. Inline steps can use `session.step.raw(...)` on `PgSingleTripSession` or the Drizzle session’s `insert`, `update` and `delete` step builders. Arguments and callbacks still undergo replay checks. The compiler treats comment-marked helpers named `insert`, `create`, `save`, `update`, `delete`, `remove`, `mutate`, `upsert` or `write` and names such as `createDeal` as possible writes. The name alone never authorizes replay.

- Use a top-level `if` with a direct `return` or `throw` for a guard before a mutation. A JavaScript-only check needs a separate stage. A barrier before a write or a fresh read after a write also requires explicit stage capacity.
- Before dispatch the runtime checks the actual captured steps, including nested helpers. A write in a read-only stage, a write with a replay-only guard, a read following a write or a different coordinator fails with `UnfusableBarrierError`. Static checks cannot inspect arbitrary helper bodies or undo external effects.
- A direct `if` with `return` or `throw` after a write checks hydrated results in JavaScript. It cannot undo that write. This makes the workflow standalone. Further queries need a separate stage. For example, return early on an empty `RETURNING` result before sending a receipt. A nested helper that tries to register a late SQL guard fails before dispatch.
- Put raw mutation guards before the first write. They gate the entire stage. A rejected mutation replays as `{ ok: false, failedGuards: [...] }` with the original guard name. Context guard failures still throw `GuardRejectedError`.

### Local state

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
- Drizzle named imports support aliases and predicates such as `ilike`, `between`, `exists`, `arrayContains` and `arrayOverlaps`, plus aggregates such as `countDistinct`. In relational reads use `where: (t, { and, eq }) => and(eq(t.id, id), eq(t.active, true))`. In Kysely use `.where(eb => eb.or([eb(eb.ref("id"), "=", id), eb("active", "=", true)]))`. The transform checks parameter bindings and nested calls. A shadowing variable named `eq` or `eb` receives no special treatment.
- Static SQL may start with a comment or a read-only `WITH` clause. Modifying CTEs count as writes and must run as [standalone statements](./mutations-and-guarded-ctes.md).
- Inline `map` and `filter` projections are recognized on array literals and `const` bindings initialized with an array literal or an awaited database query. The compiler checks the callback body too. Other receivers and named callbacks require an explicit replay decision.

For straight-line work, use direct calls or literal `Promise.all` lists of the same operation kind. The [dynamic control flow](#dynamic-control-flow) forms below have additional checks. Hoist generated IDs and timestamps out of callbacks and guards. Read mutation results through `RETURNING`. A subsequent read requires a new stage. Dynamic query text is conservatively treated as a possible write for stage planning. An opaque guard before a mutation still needs SQL-compatible comparisons or a separate stage, even when the helper itself is replayable.

See `tests/unit/replay-safety.test.ts` for rejected examples and `tests/integration/pg-result-equivalence.test.ts` for observed invocation counts and dispatches.

## Dynamic control flow

Start with the value that determines the next query. A JavaScript branch can run before capture when its inputs are already available. If it depends on database rows, PostgreSQL must be able to make the decision. Capture uses symbolic rows. Their apparent length, truthiness and field values cannot safely drive arbitrary JavaScript.

### Choose a path before capture

Use a block-bodied workflow with a terminal `if/else`, `if` followed by a fallback return, returned ternary, or `switch` with an explicit default and a return in each case. Use input flags, literals, stable `const` aliases, strict equality, `!`, `&&` and `||`. Each arm returns a recognized query or a literal. The compiler validates all arms. The selected arm alone constructs its plan. A literal return executes no SQL.

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function listTasks(s: PgSingleTripSession, mode: string) {
  "use singletrip";
  switch (mode) {
    case "open":
      return s.db.query("SELECT id FROM tasks WHERE done = false");
    case "all":
      return s.db.query("SELECT id FROM tasks");
    default:
      return null;
  }
}
```

An input can also choose a write or skip it entirely. Move conditional opaque calls such as `if (flag) return /* @singletrip-replayable */ lookup()` outside the workflow or expose a recognized query. The marker alone cannot establish the operation or determine how many queries the call will issue. Assigning the pending result to an alias and returning it later is also rejected. Await the helper directly when the call can be unconditional.

### Batch independent lookups

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function byId(s: PgSingleTripSession, ids: readonly string[]) {
  "use singletrip";
  return Promise.all(
    ids.map((id) => s.db.query("SELECT id, title FROM tasks WHERE id = $1", [id])),
  );
}
```

The batch must be the whole database workflow. Use a typed scalar array parameter, literal list or supported immutable alias. A `for (const id of ids)` loop may await one lookup or push each result into a new local array returned immediately afterward. A simple `.rows` or `.rows[0]` projection is also supported. Each iteration must be a plain parameterized read or a visible single-read repository method. Use the item directly in the values array. Calls with custom callbacks, writes, nested loops and dependencies between iterations are outside this form.

The runtime snapshots up to 100 strings, finite numbers, booleans or bigints. Sparse arrays, accessors and custom iterators fail before dispatch. An empty list normally costs zero trips. A nonempty list uses one trip and preserves positions, including duplicate keys and missing rows. The plan can contain one read per item. Prefer `ANY($1)` or a repository batch for larger sets.

### Choose one terminal read using database rows

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function taskList(s: PgSingleTripSession, id: string) {
  "use singletrip";
  const {
    rows: [user],
  } = await s.db.query<{ role: string }>("SELECT role FROM users WHERE id = $1", [id]);
  if (!user) return null;
  if (user.role === "owner") {
    return s.db.query("SELECT id FROM tasks WHERE owner_id = $1", [id]);
  }
  return s.db.query("SELECT id FROM assignments WHERE user_id = $1", [id]);
}
```

After straight-line reads, use a SQL-compatible guard and exactly two terminal raw `SELECT` calls with literal SQL and simple arguments. A returned ternary also works. Both descriptors are constructed during capture and both queries must be valid to plan. PostgreSQL gates their execution and replay verifies the selected path. Keep functions, locking clauses, modifying CTEs, writes, effects and callbacks out of the arms. An input switch, an input batch and a terminal SQL branch each own the outer workflow. Do not invoke them inside another captured plan.

### Pass computed values to SQL

In `s.db.query(text, [value])`, a whole parameter can use a first-row field, a SQL-compatible test selecting two literals of the same supported type (string, boolean or number), `result.rowCount`, `rows.length` or numeric `+`, `-` and `*`. For example, after checking that `row` exists, pass `[row.state === "closed" ? 0 : 1, rows.length, row.units * 2]` to a query with explicit target types. Use named row sets and immutable aliases. SQL counts the actual rows, including zero. Arithmetic uses double precision and requires non-null PostgreSQL `int2`, `int4`, `float4` or `float8` fields. Cast deliberately in the source query when appropriate. Default `pg` decoders return `numeric` and `bigint` as strings.

Use deterministic ordering when selecting a first row. Guards compare that row, even if a later row matches. Use strict comparisons and explicit null checks. SQL decisions assume the default driver representation. Keep custom type parsers and ORM conversions that change these values out of the decision. For sums, groups, exact decimal arithmetic and other aggregates, project the desired value explicitly in SQL.

The compiler rejects unsupported computations that feed subsequent SQL, including loop accumulators, arbitrary conversions and row-dependent query text. Pass a projected field directly. Whole row proxies and objects containing symbolic values cannot serve as ordinary bound data. Keep calculations in the workflow that reads the data. A replayable helper that depends on a symbolic value cannot compute an arbitrary parameter for a later stage in the same trip. Use ordinary JavaScript for final formatting once all database work has finished.

### Fetch related rows or follow a parent chain

Import `pgRelatedRows` or `pgAncestors` directly from `singletrip/pg` and pass the configuration to `s.db.query`. Use application-owned identifiers, a unique non-null `key` and a nonempty projection for each table. Each helper builds one bound statement and supports an optional `schema` on each table source.

```ts
import { pgAncestors, pgRelatedRows } from "singletrip/pg";

export const newestTasks = (ids: string[]) =>
  pgRelatedRows({
    parent: { table: "projects", key: "id", columns: ["id", "name"] },
    child: {
      table: "tasks",
      key: "id",
      parentKey: "project_id",
      columns: ["id", "title"],
      orderBy: [{ column: "created_at", direction: "desc" }],
    },
    parentKeys: ids,
    limitPerParent: 3,
  });

export const ancestors = (id: string) =>
  pgAncestors({
    table: "folders",
    key: "id",
    parentKey: "parent_id",
    columns: ["id", "name"],
    start: id,
    maxDepth: 12,
    maxRows: 13,
  });
```

- `pgRelatedRows` uses `LEFT JOIN LATERAL` with a limit of 1–1,000 per parent. Supply either `parentKeys` or `where: { column, value }` on the parent. Both tables support `orderBy` with `asc` or `desc`. The key breaks ties. The result is flat, with `parent_` and `child_` prefixes. A parent without matches has null child fields. Parent keys have set semantics.
- `pgAncestors` uses `WITH RECURSIVE`. Output includes `depth` and `node_` fields, starting at depth zero. It stops before revisiting a key, on a missing parent or at the first bound reached. Set `maxDepth` to 0–1,000 edges and `maxRows` to 1–1,001 rows including the start.

For [bulk writes and existing procedures](./mutations-and-guarded-ctes.md#bulk-inserts-and-stored-procedures), choose the explicit database operation. Arbitrary recursive JavaScript, an external service decision based on a row or a fresh snapshot after a write still requires redesign or a separate stage. Raising a budget alone never enables unsafe replay.
