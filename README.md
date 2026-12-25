# singletrip

The trip to the database can take longer than the query itself. Suppose an API endpoint loads an organization and counts its deals. If each query takes 1 ms and a network round trip takes 40 ms, two sequential calls spend **2 ms running SQL and 80 ms waiting on the network**.

**SingleTrip lets independent reads share one round trip to PostgreSQL.** Start them together on the same request session. SingleTrip sends one SQL statement over one connection and returns each result to its caller, so the queries can stay in separate repositories.

## Getting started

Install `singletrip` in an ESM project. The PostgreSQL driver (`pg`) is included.

```sh
npm install singletrip
```

Reuse a connection pool across requests and create one SingleTrip session per request. Both reads below already have the organization ID, so neither needs to wait for the other.

```ts
import pg from "pg";
import { adaptNodePgPool, createPgSession } from "singletrip/pg";

const pool = new pg.Pool(); // Reuse across requests in a Node server.

export async function summary(orgId: string) {
  const session = createPgSession({ client: adaptNodePgPool(pool) });
  const [org, deals] = await Promise.all([
    session.db.query<{ name: string }>("SELECT name FROM organizations WHERE id = $1", [
      orgId,
    ]),
    session.db.query<{ total: string }>(
      "SELECT count(*) AS total FROM deals WHERE org_id = $1",
      [orgId],
    ),
  ]);
  return {
    org: org.rows[0],
    total: deals.rows[0]?.total,
    trips: session.metrics().roundTripsUsed,
  };
}
```

With plain `pg`, the two calls inside `Promise.all` send separate SQL statements. SingleTrip combines them, so `trips` is `1` and you still get separate results in `org.rows` and `deals.rows`.

## Choosing a query pattern

**Start with `session.db`.** The runtime can group eligible reads that reach the same session before it dispatches them. If you await one result before starting the next query, the first trip is already spent. The default budget blocks a second dispatch with `RoundTripBudgetExceededError`. It never silently adds a trip.

| What you want                            | What you do                                                                                                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Independent reads                        | Start ordinary queries together on the same session with [`Promise.all`](./docs/eliminating-waterfalls.md#1-start-independent-reads-together).                                              |
| Authentication                           | Register a [context guard](./docs/auth-and-middleware.md) with `session.addContextGuard(...)` before starting work.                                                                         |
| A single write                           | Issue a supported [ORM or SQL write](./docs/auth-and-middleware.md#write-only-endpoints) directly through the session.                                                                      |
| Atomic writes with preconditions         | Use [`session.mutate({ guards, steps })`](./docs/eliminating-waterfalls.md#2-guard-writes-with-sessionmutate) for a fixed set of checks and writes.                                         |
| Automatic batching of independent writes | Opt in with [`batchIndependentWrites: true`](./docs/mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes) and start eligible writes together.                             |
| Mixed reads and writes                   | Enable `batchIndependentWrites` and [`allowPreWriteSnapshotReads`](./docs/eliminating-waterfalls.md#read-the-pre-write-snapshot) only for independent reads of the old state.               |
| A query needs a previous result          | Use a [join or subquery](./docs/eliminating-waterfalls.md#3-dependent-lookups). To keep supported sequential `await` calls, consider experimental [`@fused`](./docs/cross-await-fusion.md). |
| An unavoidable additional trip           | Authorize just that work with [`session.withAdditionalBudget(1, reason, action)`](./docs/eliminating-waterfalls.md#when-another-trip-is-necessary).                                         |
| Understand what happened                 | Call [`session.inspectPlan()`](./docs/debugging-and-sourcemaps.md#inspect-a-request) after the calls settle.                                                                                |

**Guards travel with the query.** Registering a guard costs zero trips. Pending guards automatically protect supported direct reads and writes, including batches. Denial raises `GuardRejectedError`. Unsupported guarded SQL is refused before dispatch. Use `session.readWithGuards(guards, load)` for route-specific read checks or an explicit outcome. Before a privileged external effect, await `session.verifyContextGuards()` and check the outcome.

**Choose write semantics explicitly.** Direct writes normally dispatch separately, even in `Promise.all`. Only opt into batching if they can run in either order and commit or fail together. An opted-in [snapshot read](./docs/mutations-and-guarded-ctes.md#postgresql-cte-snapshot-rules) sees the old state and never authorizes a sibling write. Put a required condition on the write or in a guard. Use `RETURNING` for changed values.

Follow [Eliminating waterfalls at runtime](./docs/eliminating-waterfalls.md) for examples. A repository that only needs ordinary queries can accept [`QuerySession<PgSingleTripSession>`](./docs/semantic-contract.md#the-session-api) and receive the same request session.

## When batching pays off

Start with the session, `Promise.all` and the budget. This works best for small, independent reads that share a connection when network latency matters. Parallel `pg` with multiple warm connections can be faster. A single hand-written join or combined query can be cheaper when the data access already belongs in one place. Large results pay for PostgreSQL materialization, text encoding and client decoding.

Run `npm run benchmark:reads` in a checkout with Docker. It checks row equality and reports dispatches, median and p95 elapsed time for sequential `pg`, parallel `pg`, singletrip and one hand-written query. In one local PostgreSQL 16 run, three one-row reads with a simulated 35 ms delay per dispatch took 140, 47, 47 and 46 ms respectively at the median. With 500 rows per read and no delay they took 2.13, 1.07, 4.58 and 1.32 ms. Timer delays are approximate. These figures describe a single local run and cannot predict WAN or Hyperdrive performance under load.

Run `npm run benchmark:load` to measure concurrent requests, preparation and result processing time, pool checkout, throughput, protocol bytes and client and local container CPU. The optional `--max-post-ms` checks the median time after the last driver response. Batched reads and ungated typed fusion steps use a compact PostgreSQL record stream with a metadata header per result. The driver reuses an existing CTE directly for both the header and the rows. The default target is a disposable local PostgreSQL container. See [the benchmark guide](./docs/benchmarking.md) for a measured comparison with one and four connections and the optional remote procedure.

## Contracts and limits

The [semantic contract](./docs/semantic-contract.md) explains what callers can rely on. A particular optimization, scheduling delay or SQL shape can change. Query correctness must hold with all optimizer passes disabled.

- **Session lifetime.** Create one session per request. Concurrent reads can share a bounded microtask window. An idle pool lease cannot hold up the event loop. `withAdditionalBudget` grants expire on callback completion or failure. Each queued read keeps its caller’s scope. Once shared credits run out, only readers with a common live allowance can batch together. Eager verification can separately authorize a follow-up trip.
- **Failures.** A failed batch loader rejects that loader’s waiters. Failed preparation leaves the budget untouched. A failed dispatch consumes a trip. A throwing custom field parser rejects only its caller.
- **Results.** `SingleTripPgClient` preserves PostgreSQL text types and applies each caller's parsers after sharing rows. This includes `bigint` and `numeric` strings, dates, positional duplicates and custom `getTypeParser` callbacks. Mixed literal/parameter `IN` lists, explicit casts and qualified tables bypass semantic matching. Exact SQL can still share work. PostgreSQL matches coalesced keys by equality, so alternative spellings such as `007` and `7` reach the right callers. Aliases such as `__proto__` remain own data properties.
- **Writes.** Interactive transactions are forbidden. Use client-generated UUIDv7 IDs for related inserts, and `RETURNING` to observe changed rows. Only enable automatic batching when you have checked that the writes are independent, including triggers and constraints. Enforce concurrent update invariants on the write itself. Without pending guards, locking `WITH … SELECT … FOR UPDATE` reads keep their rows. A standalone modifying CTE or `MERGE` uses a direct, budgeted dispatch. Unsupported guarded or fused forms fail before dispatch.
- **Guards.** Register lazy checks with `addContextGuard`. Keep `readWithGuards` and eager verification loaders read-only. Check the outcome before using data. Call `verifyContextGuards` before privileged non-database work. Express treats cleanup as best effort on response close.
- **Compatibility.** The proxy implements the query and lease subset used by the tested clients. Streaming cursors and interactive transactions are unsupported. The Drizzle adapter checks its prepared-query hooks at runtime and raises `UnsupportedCapabilityError` on incompatible shapes.

## Runtime examples

Use the same session for middleware, repositories and route handlers. The PostgreSQL driver ships with SingleTrip. For Drizzle, install `drizzle-orm@^0.45.0`. Node support starts at 22.15 on the 22.x line and 23.5 on later lines. Workers need `nodejs_compat` for the PostgreSQL driver and async context.

### Style A — Runtime batching with any ORM or raw `pg`

Hand `pgSession.db` (`SingleTripPgClient`) or `pgSession.db.asPgPool()` to Kysely, Knex, or raw `pg` queries. The session batches eligible reads queued in the same window. You can also pass Kysely and raw SQL queries directly as guards.

```ts
import { Kysely, PostgresDialect } from "kysely";
import { adaptNodePgPool, createPgSession } from "singletrip/pg";

const pgSession = createPgSession({ client: adaptNodePgPool(pool) });

const kysely = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: pgSession.db.asPgPool() }),
});

// Pass a Kysely builder or pgSql fragment directly as a guard (no .compile() needed)
pgSession.addContextGuard(
  "auth:active",
  kysely
    .selectFrom("members")
    .select("id")
    .where("id", "=", actorId)
    .where("org_id", "=", orgId),
);

// Both queries use this session. A denied guard rejects both in one trip.
const [organizations, deals] = await Promise.all([
  kysely.selectFrom("organizations").selectAll().where("id", "=", orgId).execute(),
  pgSession.db.query<{ total: number }>(
    "SELECT count(*)::int AS total FROM deals WHERE org_id = $1",
    [orgId],
  ),
]);
```

### Style B — Runtime guards and writes with Drizzle and Cloudflare Hyperdrive

Use `withDrizzle(...)` to add Drizzle to a PostgreSQL or Hyperdrive session. Here a route needs a named membership check and a debit. The guard checks membership. The `UPDATE` itself checks the balance so two concurrent requests cannot both spend the last credit. The handler checks `RETURNING` before reporting success. This is a runtime mutation plan.

```ts
import { and, eq, gt, sql } from "drizzle-orm";
import { openHyperdriveSession } from "singletrip/cloudflare";
import { withDrizzle } from "singletrip/drizzle";
import { createHonoSingleTrip } from "singletrip/hono";

const st = createHonoSingleTrip({
  createSession: (c: Context<Env>) =>
    withDrizzle(openHyperdriveSession({ binding: c.env.DATABASE }), { schema }),
});

app.use("*", st.middleware);

app.post("/api/credits/spend", async (c) => {
  const session = st.getSession(c);
  // actorId and orgId come from the request's verified claims.
  const results = session.unwrap(
    await session.mutate({
      guards: {
        "auth:member": session.db
          .select({ id: members.id })
          .from(members)
          .where(and(eq(members.id, actorId), eq(members.orgId, orgId))),
      },
      steps: {
        debit: session.step
          .update(organizations)
          .set({ credits: sql`${organizations.credits} - 1` })
          .where(and(eq(organizations.id, orgId), gt(organizations.credits, 0)))
          .returning({ credits: organizations.credits }),
      },
    }),
  );

  const debit = results.debit[0];
  return debit ? c.json(debit) : c.json({ error: "No available credit" }, 409);
});
```

## Optional compiler for sequential queries

When a later query depends on an earlier result, first consider a join, a subquery or a guarded runtime plan. If keeping the sequential JavaScript makes the workflow clearer, the [experimental `@fused` compiler](./docs/cross-await-fusion.md) can translate supported `await` calls and checks into one PostgreSQL statement.

Opt in with `@fused` or `"use singletrip"` and run the transform. JavaScript in a stage can run twice during capture and replay. Unverified calls fail compilation. Keep external effects outside replay. Each reached database stage spends a trip, and separate stages have no shared rollback.

<details>
<summary>Compiler setup and examples with Kysely and raw SQL</summary>

### Style C — Compiler-assisted cross-`await` fusion (experimental)

Install `typescript@^5.7.2` as a development dependency for a build plugin or a runtime dependency for `node --import singletrip/register`. See [compiler setup](./docs/cross-await-fusion.md#2-compiler-setup-singletripcompiler).

Here the organization lookup needs `deal.org_id` from a preceding `await`. Use a Kysely instance bound to the session pool, as in Style A. The integration suite runs this function against PostgreSQL and checks the driver call count.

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

#### Raw SQL without an ORM

This example also uses compiler-assisted fusion. To fetch a project and its team in one trip without the compiler, use a [join or subquery](./docs/eliminating-waterfalls.md#3-dependent-lookups). Bind values with `$1`, `$2` and so on. SingleTrip captures `session.db.query` or a typed `SingleTripPgClient.query`. Keep ordinary `pg.Client` and `pg.Pool` calls outside fusion.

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

See [replay safety and helper annotations](./docs/cross-await-fusion.md#4-checking-calls-before-replay), [dynamic control flow](./docs/cross-await-fusion.md#dynamic-control-flow) and the [compilation report](./docs/debugging-and-sourcemaps.md#compilation-report) for advanced workflows.

</details>

## Documentation

### Using the runtime

- [Eliminating waterfalls at runtime](./docs/eliminating-waterfalls.md) — Five ways to organize reads and writes explicitly, plus scoped budgets for work that needs another trip.
- [0-RTT & Eager Auth Middleware](./docs/auth-and-middleware.md) — Edge signature pre-filtering, lazy `addContextGuard` (accepting raw SQL, Drizzle, or Kysely queries), and eager `verifyContextGuards`.
- [1-RTT Mutations & Guarded CTEs](./docs/mutations-and-guarded-ctes.md) — Replacing interactive transactions with atomic CTE plans, lazy `CASE WHEN` guard short-circuiting, and `One-Time Filter` write gating.
- [Client-Side UUIDv7 IDs](./docs/client-side-ids.md) — Monotonic client-side UUIDv7 generation (`generateUuidV7` & `primaryUuidV7`).
- [HTTP Framework Adapters (Hono, itty-router, Express)](./docs/http-frameworks.md) — First-class request lifecycle, lazy/eager auth middlewares, `GuardRejectedError` status mapping, and `Server-Timing` RTT headers.
- [Cloudflare Workers & Hyperdrive Guide](./docs/cloudflare-hyperdrive.md) — Region placement, `openHyperdriveSession` / `withHyperdriveSession` (`poolMax: 1`), and `withAdditionalBudget`.
- [Semantic contract](./docs/semantic-contract.md) — Session API, safety rules, and which behaviors are optional.
- [Inspect a request](./docs/debugging-and-sourcemaps.md#inspect-a-request) — Read the execution plan and act on refusal hints.

### Advanced features and internals

- [Optional experimental compiler](./docs/cross-await-fusion.md) — Cross-`await` dependencies, annotations and replay.
- [Debugging and source maps](./docs/debugging-and-sourcemaps.md) — Runtime diagnostics, compiler reports and SQL provenance.
- [Architecture & Read Fusion](./docs/architecture.md) — 6-layer ORM-agnostic DAG, `SingleTripPgClient` driver-level proxy, typed row transport, and DataLoader coalescing.
- [Batch & CTE Query Optimizer](./docs/batch-query-optimizer.md) — 4-pass batch deduplication, guard sharing with proven predicates, primary-key coalescing and partition pruning for eligible reads.
- [Complexity audit](./docs/complexity-audit.md) — Maintenance costs, refactoring decisions and how to repeat the audit.
- [Contributor & Agent Rules](https://github.com/dvarnai/singletrip/blob/main/AGENTS.md) — Hard quality gates, 6-layer boundaries, and automated documentation sync rules.

### Agent skills

Use [`singletrip-fusion`](./.agents/skills/singletrip-fusion/SKILL.md) to choose a runtime pattern and assess when compilation helps. Use [`singletrip-debug`](./.agents/skills/singletrip-debug/SKILL.md) to inspect a session and diagnose failures. Copy the desired folder from `node_modules/singletrip/.agents/skills/` into your project's `.agents/skills/` for discovery.

## Public Exports Summary

This section is a reference for integrations. Application code can start with one session factory, its `db` property and `inspectPlan()`. `QuerySession`, `ExecutionPlan` and `ExecutionAttempt` are type-only exports from `singletrip`. Connector authors can implement the optional `PlanReporter` callback.

**Application API.** Start with session factories, `session.db`, guards, mutation steps, UUID helpers, repositories, metrics, and HTTP or platform adapters. Changes to these contracts should include an installed-consumer check and a behavior test.

**Advanced API.** The coordinator, connector hooks, fingerprint and SQL helpers, symbolic proxies, compiler and source-map utilities are for extensions or experimentation. Pin and test your integration when upgrading. Existing imports remain available. Custom connectors should type `executeReadBatch` as returning an array of row arrays and implement `fingerprintReadSql` or `canonicalizeRead` to opt in to sharing equivalent reads.

### `singletrip` (ORM-Agnostic & DB-Agnostic Core)

- `SingleTripSession` (`GuardCapableSession`, `InferDatabaseSession`, `ManagedSession`) — Request-scoped façade (`db`, `step`, `coordinator`, `addContextGuard`, `verifyContextGuards`, `readWithGuards`, `mutate`, `unwrap`, `coalesce`, `withAdditionalBudget`, `metrics`).
- `SingleTripCoordinator`, `KeyCoalescer`, `CoalescingRepository`, `normalizeQuerySource` — Microtask quiescence scheduler, DataLoader deduplicator, ORM-agnostic base repository, and universal query normalizer (`{ sql, params }` | `.toSQL()` | `.compile()`).
- `deduplicatePendingReads`, `computeReadItemDedupKey`, `adaptCanonicalAstRows`, `buildQueryFingerprint`, `normalizeSqlForFingerprint`, `serializeParamValue`, `hasVolatileSqlFunction` — AST-canonical + lexical batch read deduplication (Pass 1), row/column remapping, and volatile SQL detection.
- `replayable`, `barrier` — Stage 3 decorators for audited helpers, repository writes and effects outside capture and replay.
- `fused`, `executeCompiledFusePlan`, `assertStandaloneFusePlan`, `discoverFuseCoordinator`, `tryDiscoverFuseCoordinator`, `fuseGuard`, `createCteColumnToken`, `createCteRowRef`, `createCteSymbolicResult`, `isCteColumnToken`, `extractCteStepId` — Cross-`await` `@fused` decorator, IoC/parameter session discovery, re-entrant plan runner, guard AST builders, and symbolic CTE token proxies.
- `generateUuidV7` — Monotonic RFC 9562 UUIDv7 generator.
- `unwrapGuardedOutcome`, `defaultGuardFailureMapper`, `GuardRejectedError`, `RoundTripBudgetExceededError`, `InteractiveTransactionForbiddenError`, `UnsupportedCapabilityError`, `UnfusableBarrierError`, `UntransformedFuseError`.

### `singletrip/pg` (ORM-Agnostic `node-postgres` Engine)

- `createPgSession`, `openPgPoolSession`, `withPgPoolSession`, `adaptNodePgPool` — Pure `pg` session & pool constructors.
- `SingleTripPgClient` — `pg` client/pool proxy (`query`, `asPgPool`) that fuses concurrent reads and blocks `BEGIN` transactions.
- `pgRelatedRows` and `pgAncestors` build bounded relational and recursive read configurations. `pgBulkInsert` builds one parameterized insert. `pgProcedure` builds an explicit standalone `CALL`.
- `pgSql` & `PgRawStepFactory` — Parameterized SQL template tag and raw CTE mutation step factory.
- `PostgresConnector`, `canonicalizePgReadPayload`, `introspectPgSchemaMetadata`, `compilePgReadEnvelope`, `compilePgMutationPlan`, `compilePgFusePlan`, `parseSimplePgSelect`, `planReadEnvelopeGuardReuse`, `planPkPointLookupCoalescing`, `propagateCompositeKeyPredicates`, `injectPgWriteGuardPredicate`, `camelToSnakeCase`, `offsetPgParameters`, `stripPgCommentsAndLiterals`, `stripTrailingSemicolon`, `classifyPgStatement`, `summarizePgLabel`.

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

- `singletrip/compiler`: `analyzeSingleTripFusion`, `transformSingleTripFused`, `singleTripVitePlugin`, `singleTripEsbuildPlugin`, `singleTripRollupPlugin`, `registerSingleTripHooks`, `composeV3SourceMaps`, `decodeSourceMapLines`, `encodeInlineSourceMapComment`.
- `singletrip/register`: Zero-bundler Node.js ESM `--import` hook (`node --import singletrip/register server.ts`, also re-exporting `registerSingleTripHooks`) that compiles `@fused` Stage-3 classes and `"use singletrip"` `.ts`/`.js` modules on import via `module.registerHooks`.

---

## Quality Commands

Use `npm ci` in a checkout with Docker available. CI checks Node 22.15 with the minimum Drizzle and TypeScript peers, and current Node with the locked development dependencies. `npm pack` runs the build automatically. The package gate installs that tarball in a separate consumer, checks the base imports before adding optional peers, and checks compiler loading, Drizzle and declarations. The Drizzle consumer uses `skipLibCheck` for unrelated optional drivers. The documentation gate compares Style C with the integration test source. The packed consumer verifies application, adapter and Drizzle contracts, type-checks published examples and checks the plans and reports for compiler-assisted examples. A separate consumer loads a decorated repository and workflow across TypeScript modules. All nine entrypoints have source aliases for a clean checkout. The package check also runs the bundled `singletrip-debug` inspector from `node_modules/singletrip/.agents/skills/singletrip-debug/scripts/inspect-fused.mjs`. PostgreSQL tests compare the four optimizer passes with ordinary queries, then exercise the guard operators through compiled methods.

```bash
npm run audit:complexity   # Rank production modules and functions for review
npm run build              # ESM JavaScript and declarations
npm run test:package       # Packed-consumer smoke test
npm run check:strict       # TypeScript strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes
npm run lint               # ESLint strictTypeChecked + stylisticTypeChecked (--max-warnings=0)
npm run format:check       # Prettier verification
npm run test:architecture  # 6-layer ORM-agnostic DAG + documentation sync gate
npm run test               # Unit tests + Docker PostgreSQL 16 (raw pg + Kysely + Drizzle + routers)
npm run quality            # Full gate suite
```
