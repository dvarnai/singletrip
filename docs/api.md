# SingleTrip API reference

Start with the [PostgreSQL quickstart](../README.md#getting-started). See [organizing a request](./eliminating-waterfalls.md#organize-a-request) for where to create a session and how to pass it to repositories. The [session contract](./semantic-contract.md) explains how the budget, guards and snapshots interact.

## Request sessions

`SingleTripSession` from `singletrip` is the common session class. Use a driver or ORM factory to obtain one with a typed `db` and `step`.

| Member                                        | Use                                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `db`                                          | Issue ordinary driver or ORM queries. Start independent reads together.                                                           |
| `coalesce(bucketKey, key, loader)`            | Share a lookup loader across keys in one scope. See [batching by key](./eliminating-waterfalls.md#batch-repeated-lookups-by-key). |
| `addContextGuard(name, query)`                | Register a pending request check without a database call. A guard passes if it returns a row.                                     |
| `verifyContextGuards(options?)`               | Check access before an external effect. Check the returned outcome before acting.                                                 |
| `readWithGuards(guards, load)`                | Return a checked read outcome. Keep `load` read-only because it can run alongside the checks.                                     |
| `step`                                        | Build named mutation steps for the current driver or ORM.                                                                         |
| `mutate({ guards, steps })`                   | Run one [atomic mutation plan](./mutations-and-guarded-ctes.md) and return its outcome.                                           |
| `unwrap(outcome)`                             | Return data or step results on success and throw `GuardRejectedError` on denial.                                                  |
| `withAdditionalBudget(count, reason, action)` | Give the callback a scoped allowance. Await the work inside it.                                                                   |
| `inspectPlan()`                               | Inspect [dispatches, optimizations and refusals](./debugging-and-sourcemaps.md#inspect-a-request) without running SQL.            |
| `metrics()`                                   | Read trip counts, statement counts and charged history.                                                                           |
| `registerSchema(source)`                      | Supply enforced schema facts to the [optimizer](./batch-query-optimizer.md).                                                      |

The `singletrip` entrypoint exports the types `QuerySession`, `GuardCapableSession`, `InferDatabaseSession`, `ManagedSession`, `ExecutionPlan` and `ExecutionAttempt`. Repositories can accept `QuerySession<PgSingleTripSession>` to expose just `db` and `coalesce` in TypeScript. This still permits writes through `db`.

Use `CoalescingRepository` for key-based loading, `generateUuidV7` for [client-generated IDs](./client-side-ids.md) and `unwrapGuardedOutcome` to unwrap results outside the session. `defaultGuardFailureMapper` maps failed checks to HTTP errors. In addition to `GuardRejectedError`, handle `RoundTripBudgetExceededError`, `InteractiveTransactionForbiddenError` and `UnsupportedCapabilityError` where appropriate. See [error diagnosis](./debugging-and-sourcemaps.md#error-diagnosis).

### Configure a request session

Pass `sessionOptions` to the session factory. The defaults suit independent reads, a single write or an explicit mutation plan.

| Option                           | Default           | When to set it                                                                                                                                                 |
| -------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxRoundTrips`                  | `1`               | Set a session-wide limit. For a single necessary follow-up, prefer [a scoped allowance](./semantic-contract.md#allowance-lifetime).                            |
| `batchIndependentWrites`         | `false`           | [Group eligible concurrent writes](./eliminating-waterfalls.md#start-independent-writes-together) only if they may run in either order and commit together.    |
| `allowPreWriteSnapshotReads`     | `false`           | Requires `batchIndependentWrites`. Allow [independent reads of the pre-write state](./eliminating-waterfalls.md#read-the-pre-write-snapshot) in a write batch. |
| `optimizer` and `schemaMetadata` | Built-in settings | [Configure optional rewrites](./batch-query-optimizer.md) with accurate schema facts.                                                                          |

## PostgreSQL

Import from `singletrip/pg`.

- **Existing pool.** Use `createPgSession({ client: adaptNodePgPool(pool) })`. The application owns the pool. The resulting `PgSingleTripSession` exposes a `SingleTripPgClient` with `query` and `asPgPool()`. It supports the query and lease operations used by these examples. Streaming cursors and interactive transactions are unsupported.
- **Managed pool.** `openPgPoolSession` creates a pool and returns a session with a close function. `withPgPoolSession` closes the managed pool when its callback settles.
- **Queries.** `pgSql` builds parameterized queries. `PgRawStepFactory` provides `session.step.raw` for guarded SQL and Kysely writes. `pgRelatedRows` and `pgAncestors` build bounded relational and recursive reads. `pgBulkInsert` and `pgProcedure` build a bulk insert and a standalone procedure call. Check [the restrictions on these statements](./mutations-and-guarded-ctes.md#bulk-inserts-and-stored-procedures).
- **Metadata.** Use `introspectPgSchemaMetadata` during startup when you want [schema-aware optimizations](./batch-query-optimizer.md).

### Kysely and raw SQL

Use the session's pool adapter for a query builder that expects a `pg` pool. Here a Kysely query and a raw read share one membership check. The application supplies the pool, database type and request IDs.

```ts
import { Kysely, PostgresDialect } from "kysely";
import { adaptNodePgPool, createPgSession } from "singletrip/pg";

const pgSession = createPgSession({ client: adaptNodePgPool(pool) });

const kysely = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: pgSession.db.asPgPool() }),
});

// Pass the Kysely builder directly as a guard.
pgSession.addContextGuard(
  "auth:member",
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

## Drizzle

Install `drizzle-orm@^0.45.0` and import from `singletrip/drizzle`. Use `createDrizzlePgSession` for an existing client or `withDrizzle` to wrap an existing PostgreSQL session. `openDrizzlePgPoolSession` and `withDrizzlePgPoolSession` manage a pool. Supplying `schema` registers `DrizzleSchemaMetadataProvider`. The adapter checks the prepared-query hooks at runtime and raises `UnsupportedCapabilityError` for unsupported shapes.

`DrizzleTableRepository` supports key-based loaders and `primaryUuidV7` defines a client-generated primary key. `PgMutationStepFactory` supplies the `PgInsertStepBuilder`, `PgUpdateStepBuilder` and `PgDeleteStepBuilder` used by `session.step`.

### Guarded debit with Hono and Hyperdrive

In this route, a named guard checks membership. The `UPDATE` checks the balance itself so two concurrent requests cannot both spend the last credit. Check `RETURNING` before reporting success. This example assumes a Hono app, a Workers environment with a Hyperdrive binding, a Drizzle schema and IDs from verified request claims.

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

## Platforms and HTTP adapters

Use `openHyperdriveSession` or `withHyperdriveSession` from `singletrip/cloudflare` for a [Workers invocation](./cloudflare-hyperdrive.md). The default `poolMax` is 1.

Each [HTTP adapter](./http-frameworks.md) supplies a request session and an error handler.

| Import               | Factory                   | Error handler                   |
| -------------------- | ------------------------- | ------------------------------- |
| `singletrip/hono`    | `createHonoSingleTrip`    | `singleTripHonoErrorHandler`    |
| `singletrip/itty`    | `createIttySingleTrip`    | `singleTripIttyErrorHandler`    |
| `singletrip/express` | `createExpressSingleTrip` | `singleTripExpressErrorHandler` |

## Optional experimental compiler

See [cross-await fusion](./cross-await-fusion.md) for supported queries and replay rules.

- `singletrip` exports the decorators `fused`, `replayable` and `barrier`. `UnfusableBarrierError` reports an unsafe operation. `UntransformedFuseError` identifies a fused target that ran without the transform.
- `singletrip/compiler` exports `analyzeSingleTripFusion`, `transformSingleTripFused`, `singleTripVitePlugin`, `singleTripEsbuildPlugin`, `singleTripRollupPlugin` and `registerSingleTripHooks`. For source maps use `composeV3SourceMaps`, `decodeSourceMapLines` and `encodeInlineSourceMapComment`.
- `singletrip/register` installs the Node.js import hook on load and exports `registerSingleTripHooks`. Use `node --import singletrip/register server.ts` with the TypeScript peer installed.

## Connector and compiler internals

These exports support custom integrations. Follow the [architecture guide](./architecture.md#following-a-request) for the execution paths.

| Entrypoint      | Responsibility                       | Exports                                                                                                                                                                               |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `singletrip`    | Scheduling and query normalization   | `SingleTripCoordinator`, `KeyCoalescer`, `normalizeQuerySource`                                                                                                                       |
| `singletrip`    | Read sharing and row mapping         | `deduplicatePendingReads`, `computeReadItemDedupKey`, `adaptCanonicalAstRows`, `buildQueryFingerprint`, `normalizeSqlForFingerprint`, `serializeParamValue`, `hasVolatileSqlFunction` |
| `singletrip`    | Compiled plans and session discovery | `executeCompiledFusePlan`, `assertStandaloneFusePlan`, `discoverFuseCoordinator`, `tryDiscoverFuseCoordinator`, `fuseGuard`                                                           |
| `singletrip`    | Symbolic row references              | `createCteColumnToken`, `createCteRowRef`, `createCteSymbolicResult`, `isCteColumnToken`, `extractCteStepId`                                                                          |
| `singletrip/pg` | SQL generation and dispatch          | `PostgresConnector`, `compilePgReadEnvelope`, `compilePgMutationPlan`, `compilePgFusePlan`, `injectPgWriteGuardPredicate`                                                             |
| `singletrip/pg` | Query analysis and optimization      | `canonicalizePgReadPayload`, `parseSimplePgSelect`, `planReadEnvelopeGuardReuse`, `planPkPointLookupCoalescing`, `propagateCompositeKeyPredicates`                                    |
| `singletrip/pg` | SQL utilities                        | `camelToSnakeCase`, `offsetPgParameters`, `stripPgCommentsAndLiterals`, `stripTrailingSemicolon`, `classifyPgStatement`, `summarizePgLabel`                                           |

Custom connectors implement `DatabaseConnector`. Return one row array per item from `executeReadBatch`. Implement `fingerprintReadSql` or `canonicalizeRead` to opt into sharing equivalent queries. The optional `PlanReporter` callback records selected optimizer passes.

## Agent skills

| Task                                                                        | Skill                                                                   |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Restructure an existing endpoint and verify the trip count before and after | [`singletrip-refactor`](../.agents/skills/singletrip-refactor/SKILL.md) |
| Design a query workflow or evaluate optional compiler support               | [`singletrip-fusion`](../.agents/skills/singletrip-fusion/SKILL.md)     |
| Explain a refused request, unexpected trip or compiler diagnostic           | [`singletrip-debug`](../.agents/skills/singletrip-debug/SKILL.md)       |

If your agent discovers skills in `.agents/skills/`, copy the desired folder from `node_modules/singletrip/.agents/skills/` into that directory in your application.

An example request for an existing route is `Use $singletrip-refactor on GET /deals/:id. Keep the 403 and 404 responses distinct and test the database call count for both.`
