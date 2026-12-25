# singletrip

Batch small PostgreSQL queries from different services into one driver call. The default request budget is **one round trip**. A second unbudgeted call raises `RoundTripBudgetExceededError`, so a new sequential dependency is visible during development.

## Getting started

Install `singletrip` in an ESM project. The PostgreSQL driver (`pg`) is included.

```sh
npm install singletrip
```

Reuse a connection pool across requests and create a SingleTrip session for each request. This example loads an organization and counts its deals. Both queries already have the ID they need, so they can start together.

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

On success, `trips` is `1`. Both reads reached the same session before either result was awaited. Awaiting the organization first would spend the trip before the count started.

To see what ran, call [`session.inspectPlan()`](./docs/debugging-and-sourcemaps.md#inspect-a-request) after the queries settle. It shows which calls shared a trip, which guards applied and why a request was refused. Inspecting the session runs no SQL.

### Optional dependencies

```sh
npm install drizzle-orm@^0.45.0  # For singletrip/drizzle
npm install --save-dev typescript@^5.7.2  # For the experimental compiler
```

Install TypeScript as a runtime dependency if you preload `singletrip/register`. The package ships JavaScript and TypeScript declarations for all nine entrypoints. Node support starts at 22.15 on the 22.x line and 23.5 on later lines. Workers need `nodejs_compat` for the PostgreSQL driver and async context.

## Choosing a query pattern

Start with `session.db`. A repository that only issues ordinary queries can accept [`QuerySession<PgSingleTripSession>`](./docs/semantic-contract.md#the-session-api) and receive the same request session. Use explicit plans when a caller needs named outcomes or atomic steps. The compiler is experimental and optional.

| What you need                                             | How to do it in one trip                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One or more independent reads                             | Start them together on the same session. Pending context guards apply automatically.                                                                   |
| A route-specific read check or an explicit outcome        | Use `session.readWithGuards(guards, load)` and check `outcome.ok`.                                                                                     |
| One write, with or without a pending auth check           | Issue a supported `INSERT`, `UPDATE` or `DELETE` directly. The session applies pending context guards automatically.                                   |
| Route-specific checks or a fixed set of writes            | Use `session.mutate({ guards, steps })` for named checks, steps and an explicit success or failure result.                                             |
| Independent writes that may commit or fail together       | Enable [`batchIndependentWrites`](./docs/mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes) and start eligible writes together.   |
| Independent reads of the pre-write state alongside writes | Also enable [`allowPreWriteSnapshotReads`](./docs/eliminating-waterfalls.md#read-the-pre-write-snapshot). An empty read result still allows the write. |
| A later query needs an earlier result                     | Use a join or subquery, or compile a supported sequence of `await` calls with experimental `@fused`.                                                   |

**If middleware registered an auth guard**, issue the supported [reads](./docs/auth-and-middleware.md#automatic-read-guards) or [write](./docs/auth-and-middleware.md#write-only-endpoints) on that session. PostgreSQL checks the guard once per statement in the same trip. A failed check rejects the calls with `GuardRejectedError`. No special read wrapper, preliminary query or compiler is needed. Unsupported guarded SQL fails before dispatch.

The [runtime guide](./docs/eliminating-waterfalls.md) covers these patterns without a compiler. [Experimental fusion](./docs/cross-await-fusion.md) can translate supported JavaScript checks into SQL guards and capture ordinary session writes, so `session.mutate` is optional inside a compiled workflow. Await the workflow before starting unrelated queries on its session.

Both automatic write batches and `session.mutate` use [one PostgreSQL snapshot](./docs/mutations-and-guarded-ctes.md#postgresql-cte-snapshot-rules). Sibling writes can run in either order. A sibling `SELECT` sees the old table state. Use `RETURNING` for the changed values.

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

## Documentation

- [Semantic contract](./docs/semantic-contract.md) — Session API, safety rules, and which behaviors are optional.
- [Inspect a request](./docs/debugging-and-sourcemaps.md#inspect-a-request) — Read the execution plan and act on refusal hints.
- [Complexity audit](./docs/complexity-audit.md) — Maintenance costs, refactoring decisions and how to repeat the audit.
- [Architecture & Read Fusion](./docs/architecture.md) — 6-layer ORM-agnostic DAG, `SingleTripPgClient` driver-level proxy, typed row transport, and DataLoader coalescing.
- [Batch & CTE Query Optimizer](./docs/batch-query-optimizer.md) — 4-pass batch deduplication, guard sharing with proven predicates, primary-key coalescing and partition pruning for eligible reads.
- [Eliminating waterfalls at runtime](./docs/eliminating-waterfalls.md) — Five ways to organize reads and writes explicitly, plus scoped budgets for work that needs another trip.
- [Compiler-assisted cross-`await` fusion](./docs/cross-await-fusion.md) — Setup, replay safety and supported control flow for `@fused` and `"use singletrip"`.
- [Debugging, Source Maps, & SQL Provenance](./docs/debugging-and-sourcemaps.md) — Zero-dependency V3 VLQ source maps across Vite/Rollup/esbuild/`singletrip/register`, `/* singletrip:fuse file:line */` SQL markers, `Server-Timing` telemetry, and the [`singletrip-debug` Agent Skill](https://github.com/dvarnai/singletrip/blob/main/.agents/skills/singletrip-debug/SKILL.md).
- [1-RTT Mutations & Guarded CTEs](./docs/mutations-and-guarded-ctes.md) — Replacing interactive transactions with atomic CTE plans, lazy `CASE WHEN` guard short-circuiting, and `One-Time Filter` write gating.
- [0-RTT & Eager Auth Middleware](./docs/auth-and-middleware.md) — Edge signature pre-filtering, lazy `addContextGuard` (accepting raw SQL, Drizzle, or Kysely queries), and eager `verifyContextGuards`.
- [HTTP Framework Adapters (Hono, itty-router, Express)](./docs/http-frameworks.md) — First-class request lifecycle, lazy/eager auth middlewares, `GuardRejectedError` status mapping, and `Server-Timing` RTT headers.
- [Client-Side UUIDv7 IDs](./docs/client-side-ids.md) — Monotonic client-side UUIDv7 generation (`generateUuidV7` & `primaryUuidV7`).
- [Cloudflare Workers & Hyperdrive Guide](./docs/cloudflare-hyperdrive.md) — Region placement, `openHyperdriveSession` / `withHyperdriveSession` (`poolMax: 1`), and `withAdditionalBudget`.
- [Contributor & Agent Rules](https://github.com/dvarnai/singletrip/blob/main/AGENTS.md) — Hard quality gates, 6-layer boundaries, and automated documentation sync rules.

---

## Usage Styles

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

`withDrizzle(...)` wraps any `PgSingleTripSession` (or `openHyperdriveSession(...)`) with **official `drizzle-orm/node-postgres`** (`session.db`), typed CTE mutation builders (`session.step`), `DrizzleTableRepository`, and `primaryUuidV7()`—with **zero `.toSQL()` calls**:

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

app.post("/api/deals", async (c) => {
  const session = st.getSession(c);

  // 1-RTT atomic Guarded CTE: evaluates the quota guard, inserts deal, debits credit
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

### Style C — Compiler-assisted cross-`await` fusion (experimental)

Here the organization lookup needs `deal.org_id` from a preceding `await`. Runtime batching alone cannot see that lookup before the first read finishes. The [compiler](./docs/cross-await-fusion.md) can turn this sequence into one SQL statement.

Use `singleTripVitePlugin()`, `singleTripEsbuildPlugin()`, `singleTripRollupPlugin()` or `node --import singletrip/register`. This example uses a Kysely instance bound to the session pool, as in Style A. The integration suite runs this function against PostgreSQL and checks the number of driver calls.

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

### When do I need a decorator?

Runtime batching and explicit guards need no decorators. For compiler-assisted fusion, opt in with `@fused` or the `"use singletrip"` directive. SingleTrip captures session queries, executes their SQL once per stage and replays the surrounding JavaScript with real rows. That JavaScript can run twice. Import `replayable` and `barrier` from `singletrip` when declaring helpers.

| Inside a fused workflow                                                      | How the compiler handles it                                                                                                |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A typed session query or a repository with straight-line reads or one write  | Infers direct calls, delegation between visible methods, literal batches of reads and simple projections                   |
| A deterministic helper or an audited repository lookup with additional logic | Use `@replayable` on the method                                                                                            |
| A helper that captures writes                                                | Use `@replayable({ writes: true })` to apply guard, barrier and snapshot checks                                            |
| A notification, log or external call                                         | Use `@barrier` on the method and invoke it in a separate statement. It runs once when reached, outside capture and replay. |

A class-level `@replayable` covers construction and eligible inherited repository lookups. Custom methods need their own contract unless the compiler can infer their query. See [the repository example and inference rules](./docs/cross-await-fusion.md#when-to-declare-a-method).

- Use `/* @singletrip-replayable */`, `/* @singletrip-replayable write */` or `/* @singletrip-barrier */` as a fallback for individual calls, including standalone functions. Unknown calls fail compilation with `UnfusableBarrierError`. A larger stage budget never authorizes replay.
- A barrier between database stages requires `maxStages: 2`. A trailing barrier needs no extra trip. Check `RETURNING` results after writes to control subsequent work. An early return at that point cannot undo an earlier write. Capture rejects hidden writes in read-only stages, reads following writes and access through another session before dispatch. Helpers cannot submit an independent unified plan during capture or replay.
- Import `PgSingleTripSession` from `singletrip/pg`, `DrizzlePgSession` from `singletrip/drizzle` or `Kysely` from `kysely` for typed query parameters. The compiler checks their declarations. A variable named `db`, a raw pool or a custom repository no longer grants permission to replay. Pass Kysely a pool bound to this session. TypeScript path aliases, re-exports, typed dependency objects, supported managed factories, Drizzle relational callbacks and Kysely expression builders are covered in the [fusion guide](./docs/cross-await-fusion.md).
- Keep mutations local to a stage. Assignments to parameters, captured state, properties and array elements are rejected. Move effects into the outermost workflow. A compiled function with a barrier or multiple stages throws if invoked during capture or replay, even through a marked helper.

Keep authorization checks before the first write. The compiler can turn `const closed = account.state === "closed"; if (closed) return null` into a SQL guard. For a raw result `r`, both `r.rowCount < 1` and `r.rows.length === 0` test emptiness in SQL. For an exact count, project `COUNT(*)::int` or allow a separate stage. [Write guards and stage boundaries](./docs/cross-await-fusion.md#guards-before-writes) explains when another trip is necessary.

Place `"use singletrip"` first in an async block or module. A class or module opt-in also covers concise async arrows that return a recognized query directly. Import `fused` as a runtime value. The compiler reports misplaced directives, invalid options, unsupported explicit targets and unresolved local decorator imports with a file and line. Keep the transform enabled for those files. See [opt-in rules](./docs/cross-await-fusion.md#which-functions-are-compiled).

Use `analyzeSingleTripFusion(source, { fileName })` from `singletrip/compiler` to see which functions fused, were skipped or were rejected. The [compilation report](./docs/debugging-and-sourcemaps.md#compilation-report) estimates database trips and identifies the lines that require a fresh snapshot, a JavaScript decision or an external barrier. In a checkout, run `npm run --silent inspect:fusion -- src/service.ts`.

The npm package includes two agent skills. Use [`singletrip-fusion`](./.agents/skills/singletrip-fusion/SKILL.md) to organize queries, select annotations and decide when to split a workflow. Use [`singletrip-debug`](./.agents/skills/singletrip-debug/SKILL.md) to inspect generated code and diagnose failures. Copy the desired folder from `node_modules/singletrip/.agents/skills/` into your project's `.agents/skills/` for discovery.

The compiler recognizes supported query syntax, direct imports of common SQL helpers and a small set of built-ins. It cannot prove the behavior of arbitrary JavaScript. Keep the annotations in the source that reaches the transform. See [Cross-await fusion](./docs/cross-await-fusion.md) for the call rules and migration examples.

### Can conditional queries and loops use one trip?

**Runtime only.** Choose the query before dispatch, start independent reads together or express the decision in SQL. You can use `pgRelatedRows`, `pgAncestors` and `pgBulkInsert` directly. Use `pgProcedure` outside fusion for an existing audited procedure.

**Compiler-assisted.** The compiler accepts the patterns below and rejects unsupported query paths. The 100-item limit applies to compiled input batches. Both approaches keep the default `maxRoundTrips: 1`.

| Decision or repetition           | Supported shape                                                                                                                                          |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A request flag or mode           | Terminal `if`, ternary or non-fallthrough `switch`. Only the chosen query runs. Returning a literal can use zero trips.                                  |
| Independent lookups by input key | A bounded `Promise.all(ids.map(...))` or `for...of` with one simple read per key. Up to 100 dense scalar inputs, in order. Prefer `ANY` for a large set. |
| A row chooses a read             | A SQL-compatible test followed by two terminal plain PostgreSQL `SELECT` alternatives. Both must be safe to describe.                                    |
| A row supplies a parameter       | A direct field, a choice between literals, a row count or supported numeric arithmetic in a raw query's values array.                                    |

See [dynamic control flow](./docs/cross-await-fusion.md#dynamic-control-flow) and [bulk inserts and stored procedures](./docs/mutations-and-guarded-ctes.md#bulk-inserts-and-stored-procedures). A replay annotation cannot make a row-dependent JavaScript loop, a dynamic SQL choice or an opaque conditional query safe during capture.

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
