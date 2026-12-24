# singletrip

An opinionated, **ORM-agnostic 1-RTT database framework** built directly on **`node-postgres` (`pg`)**, with **first-party Drizzle ORM** (`singletrip/drizzle`), **Cloudflare Workers + Hyperdrive** (`singletrip/cloudflare`), and **Hono / `itty-router` / Express** support.

Because `singletrip/pg` intercepts queries at the **`pg` client/pool boundary (`SingleTripPgClient`)**, **any** SQL builder or ORM that speaks `node-postgres` (raw `pg`, Kysely, Knex, Drizzle) automatically fuses concurrent reads into **1 round trip** and enforces the `maxRoundTrips: 1` budget—while `singletrip/drizzle` adds zero-`.toSQL()` first-party Drizzle ergonomics on top of official `drizzle-orm/node-postgres`.

---

## Why `singletrip` Exists

Running an API on **Cloudflare Workers** backed by a single-region PostgreSQL database (PlanetScale Postgres, Neon, Supabase, RDS) via **Cloudflare Hyperdrive** exposes a harsh latency bottleneck:

- **Hyperdrive eliminates connection handshakes, _not_ query round trips.** Hyperdrive keeps warm regional connection pools near your database so your Worker doesn't pay `5–7` TCP + TLS + Postgres auth round trips on cold connect—**but every uncached SQL statement still pays a full speed-of-light WAN round trip between the edge Worker and your database region** (`~35–120 ms` per RTT outside the database's home region).
- **Clean layered backend code turns into a `300–600 ms` waterfall at the edge.** A typical authenticated endpoint easily performs `5–7` sequential round trips:
  1. Auth middleware checks session / tenant membership (`RTT #1`)
  2. Service loads primary record (`RTT #2`), runs a JS check
  3. Service loads dependent tenant/quota record (`RTT #3`), runs a JS check
  4. `db.transaction()` executes `BEGIN` (`RTT #4`) -> `INSERT` (`RTT #5`) -> `UPDATE` (`RTT #6`) -> `COMMIT` (`RTT #7`)
     On a co-located server (`0.3 ms` per RTT), `7 RTTs` costs `~2 ms` and nobody notices. Over Worker <-> Hyperdrive <-> single-region Postgres (`70 ms` per RTT), those same `7 RTTs` burn **`~490 ms` of pure network wait time** while holding scarce pooled Hyperdrive connections and row locks open across WAN hops.

`singletrip` enforces a hard **`1-RTT` request budget (`maxRoundTrips: 1`)** by collapsing lazy auth guards, DataLoader repository lookups, concurrent queries across heterogeneous ORMs, cross-`await` sequential reads/guards (`@fused`), and multi-table mutations into **one atomic PostgreSQL round trip**.

---

## Compromises & Trade-Offs We Intentionally Accept

Reducing database round trips to `1` across an edge-to-origin link is not free. `singletrip` makes explicit, opinionated trade-offs that favor **Cloudflare Workers + Hyperdrive + remote Postgres** over traditional stateful server patterns:

1. **No Interactive `BEGIN ... COMMIT` Transactions (`InteractiveTransactionForbiddenError`)**
   - You cannot open an interactive transaction (`db.transaction(...)`), run arbitrary JavaScript or `fetch()` calls mid-transaction, and `COMMIT` later.
   - Instead, multi-step writes and preconditions must compile into single-statement **Guarded CTEs** (`session.mutate(...)` or `@fused`). This keeps lock hold duration sub-millisecond inside PostgreSQL and works cleanly with **Hyperdrive transaction-mode connection pooling** (where consecutive statements aren't guaranteed the same backend connection unless pinned to a transaction).
2. **Fused Envelopes Bypass Hyperdrive's Per-Query Edge Cache**
   - Hyperdrive can cache identical standalone read-only `SELECT` queries at the edge. Packing user-specific auth guards + multiple reads into a composite JSON/CTE envelope cuts uncached origin trips from `N -> 1`, **at the cost of making that composite query uncacheable by Hyperdrive** (note: when Pass 1 deduplicates a batch down to a single read, `singletrip` intentionally unwraps the JSON envelope into a plain `SELECT` so Hyperdrive _can_ still cache it). High-hit-rate public catalog queries are better served via edge cache (`caches.default` / KV) or an isolated cacheable read than fused with per-user state.
3. **PostgreSQL JSON Serialization CPU vs. Network RTT Latency**
   - Fusing heterogeneous queries into one statement uses PostgreSQL `row_to_json` / `json_agg` / `json_object_agg` (plus stringification for `> 15`-digit 64-bit `bigint`s), trading `~0.1–0.5 ms` of database CPU and slightly larger JSON wire framing to save `35–120 ms` per eliminated network hop. That is a `~100x` win over Hyperdrive/WAN, **but the wrong trade-off** for `0.1 ms` Unix-socket localhost databases at extreme CPU saturation or multi-megabyte bulk streaming queries.
4. **PostgreSQL Pre-Statement MVCC Snapshot Semantics Inside CTEs**
   - Every CTE inside a single `WITH` statement observes the **same pre-statement table snapshot**. Step B cannot `SELECT FROM "deals"` expecting to see rows inserted into `"deals"` by Step A in the same 1-RTT plan—it must reference Step A's `.returning()` output or share client-generated IDs upfront.
5. **Client-Side UUIDv7 Primary Keys Instead of `SERIAL` / `gen_random_uuid()`**
   - Inserting parent and child rows (`deals` + `line_items` + `audit_logs`) in 1 RTT means you cannot wait for the database to generate and return an auto-increment `SERIAL` ID first. Application entities are expected to generate monotonic, B-tree-friendly RFC 9562 UUIDv7 IDs on the client (`generateUuidV7` / `primaryUuidV7`).
6. **Lazy `0-RTT` Auth Defers DB Revocation Checks Until the First Query**
   - `session.addContextGuard(...)` runs in `0 RTT` during middleware and attaches the SQL check to your route's first read or mutation (`1 RTT` total instead of `2`). Consequently, code executing _before_ your first DB call runs prior to database-level session/role verification: any route that triggers an external side effect first (Stripe, email, R2 upload) **must** explicitly call `await session.verifyContextGuards()` (`1` upfront RTT).
7. **Compile-Time Subset & In-Memory Capture Replay for `@fused`**
   - Cross-`await` fusion (`@fused` / `"use singletrip"`) requires a build plugin (`singletrip/compiler`) or Node loader (`singletrip/register`), runs the function body twice in memory (`0`-I/O symbolic proxy capture + hydrated replay), and **forbids dynamic SQL control flow** (`for`/`while` loops containing `await`, `if/else` branching across different SQL queries, or JS string/math transformations fed into downstream SQL parameters). Genuine multi-trip flows (`read user -> await argon2.verify(...) -> insert session`) must explicitly opt into `@fused({ maxStages: 2 })` or `session.withAdditionalBudget(...)`.
8. **Loud Budget Failures Instead of Silent Waterfalls**
   - Sequential unbudgeted queries throw `RoundTripBudgetExceededError` at runtime instead of silently degrading latency. Integrating legacy multi-query code requires either refactoring to fused patterns or consciously raising `maxRoundTrips` / wrapping sections in `withAdditionalBudget`.

---

## Documentation

- [Architecture & Read Fusion](./docs/architecture.md) — 6-layer ORM-agnostic DAG, `SingleTripPgClient` driver-level proxy, dual object/array JSON read envelopes, and DataLoader coalescing.
- [Batch & CTE Query Optimizer](./docs/batch-query-optimizer.md) — 4-pass batch deduplication, guard-from-read 1-row CTE reuse, zero-repo PK auto-coalescing, and cross-CTE composite-key/partition pushdown.
- [Cross-`await` Query Fusion (`@fused` & `"use singletrip"`)](./docs/cross-await-fusion.md) — Zero-indentation compile-time + symbolic CTE lowering of sequential `READ -> CHECK -> READ / WRITE` TypeScript into 1-RTT SQL across Drizzle, Kysely, and raw `pg`.
- [Eliminating `READ -> CHECK -> READ / WRITE` Waterfalls](./docs/eliminating-waterfalls.md) — Backwards compatibility for legacy multi-RTT flows and 5 patterns for refactoring sequential JS checks into 1-RTT SQL guards and fused reads.
- [1-RTT Mutations & Guarded CTEs](./docs/mutations-and-guarded-ctes.md) — Replacing interactive transactions with atomic CTE plans, lazy `CASE WHEN` guard short-circuiting, and `One-Time Filter` write gating.
- [0-RTT & Eager Auth Middleware](./docs/auth-and-middleware.md) — Edge signature pre-filtering, lazy `addContextGuard` (accepting raw SQL, Drizzle, or Kysely queries), and eager `verifyContextGuards`.
- [HTTP Framework Adapters (Hono, itty-router, Express)](./docs/http-frameworks.md) — First-class request lifecycle, lazy/eager auth middlewares, `GuardRejectedError` status mapping, and `Server-Timing` RTT headers.
- [Client-Side UUIDv7 IDs](./docs/client-side-ids.md) — Monotonic client-side UUIDv7 generation (`generateUuidV7` & `primaryUuidV7`).
- [Cloudflare Workers & Hyperdrive Guide](./docs/cloudflare-hyperdrive.md) — Region placement, `openHyperdriveSession` / `withHyperdriveSession` (`poolMax: 1`), and `withAdditionalBudget`.
- [Contributor & Agent Rules](./AGENTS.md) — Hard quality gates, 6-layer boundaries, and automated documentation sync rules.

---

## Usage Styles

### Style A: Any ORM or Raw `pg` (`singletrip/pg` — Zero Drizzle Required)

Hand `pgSession.db` (`SingleTripPgClient`) or `pgSession.db.asPgPool()` to Kysely, Knex, or raw `pg` queries. Concurrent queries fuse automatically in **1 wire RTT**, and Kysely/raw queries work directly as guards without calling `.compile()`:

```ts
import { Kysely, PostgresDialect } from "kysely";
import { adaptNodePgPool, createPgSession, pgSql } from "singletrip/pg";

const pgSession = createPgSession({ client: adaptNodePgPool(pool) });

const kysely = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: pgSession.db.asPgPool() }),
});

// Pass a Kysely builder or pgSql fragment directly as a guard (no .compile() needed)
pgSession.addContextGuard(
  "auth:active",
  kysely.selectFrom("members").select("id").where("id", "=", actorId),
);

// Kysely + raw pg queries in the same tick fuse into 1 SQL round trip!
const outcome = await pgSession.readWithGuards({}, () =>
  Promise.all([
    kysely.selectFrom("organizations").selectAll().where("id", "=", orgId).execute(),
    pgSession.db.query<{ total: number }>(
      "SELECT count(*)::int AS total FROM deals WHERE org_id = $1",
      [orgId],
    ),
  ]),
);
```

### Style B: First-Party Drizzle ORM + Cloudflare Hyperdrive (`singletrip/drizzle` + `singletrip/cloudflare`)

`withDrizzle(...)` wraps any `PgSingleTripSession` (or `openHyperdriveSession(...)`) with **official `drizzle-orm/node-postgres`** (`session.db`), typed CTE mutation builders (`session.step`), `DrizzleTableRepository`, and `primaryUuidV7()`—with **zero `.toSQL()` calls**:

```ts
import { and, eq, gt, sql } from "drizzle-orm";
import { openHyperdriveSession } from "singletrip/cloudflare";
import { DrizzleTableRepository, primaryUuidV7, withDrizzle } from "singletrip/drizzle";
import { createHonoSingleTrip } from "singletrip/hono";

const st = createHonoSingleTrip({
  createSession: (c: Context<Env>) =>
    withDrizzle(openHyperdriveSession({ binding: c.env.DATABASE }), { schema }),
});

app.use("*", st.middleware);

app.post("/api/deals", async (c) => {
  const session = st.getSession(c);

  // 1-RTT atomic Guarded CTE: evaluates auth + quota guards, inserts deal, debits credit
  const results = session.unwrap(
    await session.mutate({
      guards: {
        "domain:has_credits": session.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(and(eq(organizations.id, orgId), gt(organizations.credits, 0))),
      },
      steps: {
        deal: session.step
          .insert(deals)
          .values({ orgId, ownerId: actorId, title: "Enterprise", amountCents: 250_000 })
          .returning(),
        debit: session.step
          .update(organizations)
          .set({ credits: sql`${organizations.credits} - 1` })
          .where(eq(organizations.id, orgId))
          .returning({ credits: organizations.credits }),
      },
    }),
  );

  return c.json(results.deal[0], 201);
});
```

### Style C: Sequential `async/await` Fusion (`@fused`, `"use singletrip"`, `singletrip/compiler`, & `singletrip/register`)

Enable `singleTripVitePlugin()` / `singleTripEsbuildPlugin()` from `singletrip/compiler`—or run plain Node.js with `node --import singletrip/register server.ts` (zero bundler required)—and write normal sequential `READ -> JS CHECK -> DEPENDENT READ -> WRITE` TypeScript with IoC-injected or parameter sessions, compiled automatically into **1 atomic Guarded CTE round trip**:

```ts
import { eq, sql } from "drizzle-orm";
import { fused } from "singletrip";

@fused
export class BillingService {
  public async debitOrgForDeal(session: AppSession, dealId: string, cost: number) {
    const deal = await session.db.query.deals.findFirst({ where: eq(deals.id, dealId) });
    if (!deal) {
      throw new NotFoundError();
    }

    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, deal.orgId),
    });
    if (!org || org.credits < cost) {
      throw new ConflictError("Insufficient credits");
    }

    const [updated] = await session.db
      .update(organizations)
      .set({ credits: sql`${organizations.credits} - ${cost}` })
      .where(eq(organizations.id, org.id))
      .returning();

    return { deal, updated };
  }
}
```

**What hits PostgreSQL over the wire (`1 RTT`, `0` interactive `BEGIN`/`COMMIT`):**

```sql
/* singletrip:fuse DealCheckoutService.purchaseDeal */
WITH
  "_st_r0" AS (
    SELECT "id", "org_id", "title" FROM "deals" WHERE "deals"."id" = $1 LIMIT 1
  ),
  "_st_g0" AS (
    SELECT (EXISTS(SELECT 1 FROM "_st_r0")) AS "ok"
  ),
  "_st_r1" AS (
    -- Symbolic `deal.orgId` token lowered into a correlated CTE scalar reference:
    SELECT "id", "active", "credits" FROM "organizations"
    WHERE "organizations"."id" = (SELECT "_st_r0"."org_id" FROM "_st_r0" LIMIT 1) LIMIT 1
  ),
  "_st_g1" AS (
    -- De Morgan negation of `if (!org || !org.active || org.credits < cost)`
    SELECT CASE WHEN "_st_g0"."ok" THEN (
      EXISTS(SELECT 1 FROM "_st_r1")
      AND EXISTS(SELECT 1 FROM "_st_r1" WHERE "_st_r1"."active" IS TRUE)
      AND EXISTS(SELECT 1 FROM "_st_r1" WHERE "_st_r1"."credits" >= $2)
    ) ELSE false END AS "ok" FROM "_st_g0"
  ),
  "_st_guard_summary" AS (
    SELECT (SELECT "ok" FROM "_st_g1") AS "all_passed"
  ),
  "_st_w2" AS (
    -- Gated on _st_guard_summary.all_passed PLUS automatic TOCTOU WHERE pushdown:
    UPDATE "organizations" SET "credits" = "organizations"."credits" - $3
    WHERE ("organizations"."id" = (SELECT "_st_r1"."id" FROM "_st_r1" LIMIT 1))
      AND (
        (SELECT "all_passed" FROM "_st_guard_summary")
        AND (true AND "organizations"."active" IS TRUE AND "organizations"."credits" >= $4)
      )
    RETURNING "id", "name", "active", "credits", "revenue_cents"
  )
SELECT
  (SELECT "all_passed" FROM "_st_guard_summary") AS "ok",
  json_build_array((SELECT "ok" FROM "_st_g0"), (SELECT "ok" FROM "_st_g1")) AS "guards",
  ...
```

See [Cross-`await` Query Fusion](./docs/cross-await-fusion.md) and [Batch & CTE Query Optimizer](./docs/batch-query-optimizer.md) for full before/after generated SQL examples across all 4 optimizer passes.

---

## Public Exports Summary

### `singletrip` (ORM-Agnostic & DB-Agnostic Core)

- `SingleTripSession` (`GuardCapableSession`, `InferDatabaseSession`, `ManagedSession`) — Request-scoped façade (`db`, `step`, `coordinator`, `addContextGuard`, `verifyContextGuards`, `readWithGuards`, `mutate`, `unwrap`, `coalesce`, `withAdditionalBudget`, `metrics`).
- `SingleTripCoordinator`, `KeyCoalescer`, `CoalescingRepository`, `normalizeQuerySource` — Microtask quiescence scheduler, DataLoader deduplicator, ORM-agnostic base repository, and universal query normalizer (`{ sql, params }` | `.toSQL()` | `.compile()`).
- `deduplicatePendingReads`, `buildQueryFingerprint`, `normalizeSqlForFingerprint`, `hasVolatileSqlFunction` — Batch-level Common Subexpression Elimination (Pass 1) and volatile SQL detection.
- `fused`, `executeCompiledFusePlan`, `discoverFuseCoordinator`, `tryDiscoverFuseCoordinator`, `fuseGuard`, `createCteColumnToken`, `createCteRowRef`, `createCteSymbolicResult`, `isCteColumnToken`, `extractCteStepId` — Cross-`await` `@fused` decorator, IoC/parameter session discovery, re-entrant plan runner, guard AST builders, and symbolic CTE token proxies.
- `generateUuidV7` — Monotonic RFC 9562 UUIDv7 generator.
- `unwrapGuardedOutcome`, `defaultGuardFailureMapper`, `GuardRejectedError`, `RoundTripBudgetExceededError`, `InteractiveTransactionForbiddenError`, `UnsupportedCapabilityError`, `UnfusableBarrierError`, `UntransformedFuseError`.

### `singletrip/pg` (ORM-Agnostic `node-postgres` Engine)

- `createPgSession`, `openPgPoolSession`, `withPgPoolSession`, `adaptNodePgPool` — Pure `pg` session & pool constructors.
- `SingleTripPgClient` — Drop-in `pg` client/pool proxy (`query`, `asPgPool`) that fuses concurrent reads from any ORM and blocks `BEGIN` transactions.
- `pgSql` & `PgRawStepFactory` — Parameterized SQL template tag and raw CTE mutation step factory.
- `PostgresConnector`, `introspectPgSchemaMetadata`, `compilePgReadEnvelope`, `compilePgMutationPlan`, `compilePgFusePlan`, `parseSimplePgSelect`, `planReadEnvelopeGuardReuse`, `planPkPointLookupCoalescing`, `propagateCompositeKeyPredicates`, `injectPgWriteGuardPredicate`, `camelToSnakeCase`, `offsetPgParameters`, `stripPgCommentsAndLiterals`, `stripTrailingSemicolon`, `classifyPgStatement`, `summarizePgLabel`.

### `singletrip/drizzle` (First-Party Drizzle ORM Layer)

- `withDrizzle`, `createDrizzlePgSession`, `openDrizzlePgPoolSession`, `withDrizzlePgPoolSession` — Official `drizzle-orm/node-postgres` session wrappers.
- `DrizzleTableRepository`, `primaryUuidV7`, & `DrizzleSchemaMetadataProvider` — Typed Drizzle coalescing repository, UUIDv7 primary-key column helper, and `SchemaMetadataProvider` implementation.
- `PgMutationStepFactory`, `PgInsertStepBuilder`, `PgUpdateStepBuilder`, `PgDeleteStepBuilder` — Typed Drizzle CTE mutation builders.

### `singletrip/cloudflare` (First-Party Cloudflare Workers & Hyperdrive Layer)

- `openHyperdriveSession` & `withHyperdriveSession` — ORM-agnostic Cloudflare Hyperdrive per-invocation session helpers (`poolMax: 1`).

### `singletrip/hono`, `singletrip/itty`, `singletrip/express` (HTTP Router Toolkits)

- `singletrip/hono`: `createHonoSingleTrip`, `singleTripHonoErrorHandler`.
- `singletrip/itty`: `createIttySingleTrip`, `singleTripIttyErrorHandler`.
- `singletrip/express`: `createExpressSingleTrip`, `singleTripExpressErrorHandler`.

### `singletrip/compiler` & `singletrip/register` (Cross-`await` AST Compiler, Bundler Plugins, & Node Loader Hook)

- `singletrip/compiler`: `transformSingleTripFused`, `singleTripVitePlugin`, `singleTripEsbuildPlugin`, `singleTripRollupPlugin`, `registerSingleTripHooks`.
- `singletrip/register`: Zero-bundler Node.js ESM `--import` hook (`node --import singletrip/register server.ts`, also re-exporting `registerSingleTripHooks`) that compiles `@fused` Stage-3 classes and `"use singletrip"` `.ts`/`.js` modules on import via `module.registerHooks`.

---

## Quality Commands

```bash
npm run check:strict       # TypeScript strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes
npm run lint               # ESLint strictTypeChecked + stylisticTypeChecked (--max-warnings=0)
npm run format:check       # Prettier verification
npm run test:architecture  # 6-layer ORM-agnostic DAG + documentation sync gate
npm run test               # Unit tests + Docker PostgreSQL 16 (raw pg + Kysely + Drizzle + routers)
npm run quality            # Full gate suite
```
