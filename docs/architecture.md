# Architecture & Read Fusion

The [runtime](./eliminating-waterfalls.md) works through the request session and its database client. The build-time compiler is an optional path for supported sequential code. Runtime batching and guarded mutation plans work without it.

`singletrip` is organized as a **6-layer ORM-agnostic directed acyclic graph** enforced mechanically by `scripts/quality/check-architecture.mjs`:

1. **Layer 1 — Core (`singletrip` -> `src/core/`)**
   - The core depends on connector capabilities and has no driver, ORM, compiler or framework imports. The async-context backend in `ambient-fuse-storage.ts` uses `AsyncLocalStorage` from `node:async_hooks` for replay and budget scopes. Workers need `nodejs_compat`.
   - Owns `SingleTripCoordinator`, `KeyCoalescer`, `CoalescingRepository`, `SingleTripSession`, `SchemaMetadataProvider`, Pass 1 exact read deduplication (`deduplicatePendingReads`), `fused` / `executeCompiledFusePlan` / `fuseGuard` / symbolic `CteColumnToken` proxies, `normalizeQuerySource` (accepting `{ sql, params }`, `.toSQL()`, or `.compile()`), `generateUuidV7`, `unwrapGuardedOutcome`, `defaultGuardFailureMapper`, and typed guardrail errors (`GuardRejectedError`, `RoundTripBudgetExceededError`, `InteractiveTransactionForbiddenError`, `UnsupportedCapabilityError`, `UnfusableBarrierError`, `UntransformedFuseError`).
2. **Layer 2 — Driver Connectors (`singletrip/pg` -> `src/connectors/pg/`)**
   - Pure `node-postgres` (`pg`) engine (`PostgresConnector`, `SingleTripPgClient`, `createPgSession`, `openPgPoolSession`, `withPgPoolSession`, `adaptNodePgPool`, `pgSql`, `PgRawStepFactory`, `compilePgFusePlan`, `injectPgWriteGuardPredicate`, `camelToSnakeCase`, `introspectPgSchemaMetadata`, and Passes 2–4 of the Batch & CTE Query Optimizer).
   - Zero Drizzle or Cloudflare/Hyperdrive dependencies (`orm-boundary`, `orm-leak`, and `platform-leak` enforce this).
3. **Layer 3 — First-Party ORM Layers (`singletrip/drizzle` -> `src/orm/drizzle/`)**
   - Built on official `drizzle-orm/node-postgres` (`drizzle({ client })`) over `SingleTripPgClient` (`withDrizzle`, `createDrizzlePgSession`, `openDrizzlePgPoolSession`, `withDrizzlePgPoolSession`, `DrizzleTableRepository`, `DrizzleSchemaMetadataProvider`, `primaryUuidV7`, `PgMutationStepFactory`).
   - `drizzle-compatibility.ts` checks `db._.session.prepareQuery`, each prepared query's `execute` and `db.transaction` before wrapping them. Drizzle upgrades can change these internals. CI exercises Drizzle 0.45.0 and the lockfile version. Unsupported shapes raise `UnsupportedCapabilityError`. During capture, raw `execute` preserves the PostgreSQL result from the session proxy. Only mapped queries need a synthetic result array.
4. **Layer 4 — First-Party Platform Layers (`singletrip/cloudflare` -> `src/platforms/cloudflare/`)**
   - ORM-agnostic Cloudflare Workers + Hyperdrive integration (`openHyperdriveSession`, `withHyperdriveSession`) built on `singletrip/pg` (`poolMax: 1`). Compose with `withDrizzle(...)` when using Drizzle.
5. **Layer 5 — HTTP Router Toolkits (`singletrip/hono`, `singletrip/itty`, `singletrip/express` -> `src/http/`)**
   - Structurally typed, zero-dependency HTTP adapters compatible with raw `pg`, Kysely, or Drizzle sessions.
6. **Layer 6 — Build-Time Cross-`await` Compiler (`singletrip/compiler` & `singletrip/register` -> `src/compiler/`)**
   - Build-time TypeScript AST transform (`transformSingleTripFused`), zero-dependency bundler plugins (`singleTripVitePlugin`, `singleTripEsbuildPlugin`, `singleTripRollupPlugin`), and zero-bundler `node --import singletrip/register` loader hook. Runtime layers never import `src/compiler/` (`compiler-boundary`). The transform reads package and method names from `compiler-contracts.json`. It traces relative TypeScript declarations on demand without importing an ORM or executing application modules. A dependency-free statement classifier in core is shared by the compiler and PostgreSQL connector.
   - The compiler follows visible repository calls and retains the result shape of each read in a literal batch. The planner and emitter use the same stage-local bindings to trace guards back to their original result, column or comparison. After a stage boundary, prior results are ordinary JavaScript values. The [fusion guide](./cross-await-fusion.md#guards-before-writes) describes which checks can run in SQL.

---

The compiler discovers declarations in `fusion-targets.ts`. Unsupported explicit opt-ins produce errors at their original locations. `analyzeSingleTripFusion` and `transformSingleTripFused` share planning and diagnostics. Estimates count the actual database partitions. The transform emits no partial module on failure. See the [compilation report](./debugging-and-sourcemaps.md#compilation-report).

`project-sources.ts` reads the entry file’s TypeScript resolution settings and caches only requested project sources for the current transform. `relative-declarations.ts` follows explicit and star exports without running imported modules. Ambiguous symbols cannot authorize replay.

The compiler checks calls before partitioning a fused function. `replay-decorators.ts` verifies the imported `replayable` and `barrier` decorators. `replay-classes.ts` resolves their class and method declarations, including typed injected repositories. `query-wrapper.ts` and `query-wrapper-values.ts` trace immutable locals, straight-line reads or one write, and supported result projections. Direct column maps preserve the source step for SQL existence checks. `replay-annotations.ts` retains call-site markers as a fallback, `local-bindings.ts` shares a per-file TypeScript checker, and `database-receiver.ts` traces types and factory imports before `database-operation.ts` classifies query chains. `replay-safety.ts` rejects unclassified calls. After partitioning, `replay-mutations.ts` checks writes against each stage’s local declarations. `assertStandaloneFusePlan` checks the ambient context and coordinator before entering workflows with barriers or multiple stages. See [cross-await fusion](./cross-await-fusion.md).

The package gate installs a tarball into an independent consumer. It checks application and router contracts before loading optional peers, then Drizzle contracts, compiler behavior and the examples in the package. The [API reference](./api.md) lists the entrypoints and exports. The README's guarded write must match the [mutation guide](./mutations-and-guarded-ctes.md#automatic-context-guards). The package check exercises the guarded write and checks the raw SQL and Kysely examples in the [compiler guide](./cross-await-fusion.md) against their PostgreSQL fixtures. Update those fixtures alongside changes to supported APIs.

## Following a request

For the application-level rules see the [session contract](./semantic-contract.md). A repository can depend on `QuerySession<TSession>` without wrapping the session or creating a second coordinator. The [complexity audit](./complexity-audit.md) records why the dispatch paths are separate.

| Path               | Where to start                                                                                                                             | What to verify                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Concurrent reads   | `SingleTripPgClient.query` → `SingleTripCoordinator.enqueueRead` → `executeOptimizedReadBatchFlush` → `PostgresConnector.executeReadBatch` | Compare rows and dispatch count in `pg-result-equivalence.test.ts`.                   |
| Guarded reads      | `executeOptimizedReadBatchFlush` → `PostgresConnector.prepareGuardedReads` → `compilePgGuardedReadEnvelope`                                | Check short-circuiting and one wire call in `direct-read-guards.test.ts`.             |
| Guards and writes  | `SingleTripSession.mutate` → `SingleTripCoordinator.mutate` → `compilePgMutationPlan`                                                      | Inspect guard failures, `RETURNING` and query plans in `postgres-singletrip.test.ts`. |
| Transformed method | `transformSingleTripFused` → `executeCompiledFusePlan` → `ActiveFusePlanSession` → `compilePgFusePlan` → replay                            | Compare returned IDs with persisted rows in `cross-await-fused.test.ts`.              |
| HTTP request       | Adapter middleware → session factory → handler → metrics and close                                                                         | See `http-routers-singletrip.test.ts` and `http-lifecycle.test.ts`.                   |

A connector may supply `canonicalizeRead` for semantic equivalence and `fingerprintReadSql` for normalized text. Return `null` to decline a match. Without either hook, callers keep separate SQL work in the same batch. The root fingerprint helpers use PostgreSQL semantics. A preparation error rejects the queued callers before the budget is consumed.

For [automatic read guards](./auth-and-middleware.md#automatic-read-guards), the coordinator collects the pending checks once per dispatch. A connector implements `prepareGuardedReads(guards, items, originals?, reportPlan?)` to validate the input and return a dispatch function. When deduplication removed followers, `originals` includes every submitted read so an unsupported query cannot hide behind an equivalent one. A missing hook or unsupported input fails before the budget charge. The dispatch function accepts the optional savings callback and returns one array of rows per physical item. It must enforce every check in the statement and throw `GuardRejectedError` on denial before decoding any rows.

The coordinator supplies identity decoders to `executeReadBatch(items, reportSavings?)`. Return one row array per item in order, even when empty. A connector that combines more items can call `reportSavings(count)` to update metrics separately. The return type is `Promise<readonly (readonly unknown[])[]>`. The coordinator remaps columns and calls each original decoder. A failed driver dispatch rejects the whole batch and consumes one trip. A throwing decoder rejects only its caller. When a `KeyCoalescer` loader throws or returns a rejected promise, every waiter on that loader rejects and other buckets continue.

### How execution plans are recorded

`execution-history.ts` creates a request-local attempt at dispatch preparation. `RoundTripBudgetTracker.consume` assigns its trip only on a successful charge. The read path in `read-batch-execution.ts` records the original callers and maps deduplication leaders back to those positions. `canonical-row-remapper.ts` projects rows for each caller. `independent-write-queue.ts` records guarded writes and snapshot reads. `plan-execution.ts` handles explicit mutations and compiled stages.

Connectors can accept an optional final `PlanReporter` in `executeReadBatch`, `prepareGuardedReads` and `executeUnifiedPlan`. Report the selected rewrite and zero-based indexes into the input items or unified steps, before connector reductions. Exclude separate guard arrays. The core accounts for their offset and any duplicate callers. `PostgresConnector` reports decisions from the optimizer itself. Connector authors need no SQL parsing for diagnostics. See [Inspect a request](./debugging-and-sourcemaps.md#inspect-a-request).

## Driver-Level Query Interception (`SingleTripPgClient`)

Every ORM and SQL builder on `node-postgres` funnels through `client.query(...)` or `pool.connect() -> client.query(...)`. `SingleTripPgClient` classifies each statement via `classifyPgStatement` (after stripping SQL comments and literals with `stripPgCommentsAndLiterals` and summarizing labels with `summarizePgLabel`):

- **Transaction Control (`BEGIN`, `START TRANSACTION`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`):** Immediately rejected with `InteractiveTransactionForbiddenError` (`0` wire queries), blocking `drizzleDb.transaction()`, `kysely.transaction()`, and manual `BEGIN` calls alike.
- **Reads.** The coordinator batches reads over a window of eight quiet microtasks. Enqueuing work or opening or releasing a pool lease restarts the window. An idle lease alone schedules no polling. A query delayed until a later event-loop turn may need a separate budget.
- **Read guards.** Pending context checks use ordered `EXISTS` queries and a `CASE` around every result projection, even for one read. A failed check rejects the batch. Explicit-only `readWithGuards` and `verifyContextGuards` keep their outcome path. When direct reads join them, the scheduler identifies shared checks by registration and captured parameters, never by a user-supplied label. The explicit callers receive an outcome, and the direct callers get rows or a rejection.
- **Scope ownership.** `BudgetedReadQueue` records each enqueue context. A session credit can cover a mixed batch. After shared credits run out, groups split before deduplication and spend the innermost active grant shared by every member. A lease or an unrelated query cannot lend a grant by scheduling the flush first. Coalesced loaders keep their original scope too.
- **Direct writes.** The coordinator collects pending context guards before dispatch. One guarded direct write dispatches immediately by default. `DatabaseConnector.prepareGuardedWrites(plan)` validates the complete group, including any snapshot reads, and returns a function that sends the compiled statement after the budget charge. A connector without that capability rejects guarded writes before dispatch. PostgreSQL uses one ordered set of checks to gate every write and snapshot read. A denial rejects the group with `GuardRejectedError`. Standalone statements with data-changing CTEs and `MERGE` spend one mutation trip and run at the top level, preserving the outer result. Unsupported nested forms fail before dispatch. Guarded read loaders cannot write through the session. See [mutation semantics](./mutations-and-guarded-ctes.md).
- **Opt-in direct writes.** With `batchIndependentWrites: true`, `IndependentWriteQueue` uses the same eight quiet microtasks as reads. A mixed window fails before either queue dispatches unless `allowPreWriteSnapshotReads: true` is also set. Unguarded mixed plans require `assertSnapshotReads(reads, steps)` in addition to write validation. The connector receives `snapshotReads` and returns `snapshotRows` in read submission order after running one statement. For multiple unguarded writes or an unguarded mixed plan the connector must implement `assertIndependentWrites(steps)` and support atomic mutation plans. Replacements of pending guards invalidate queued writes. New checks registered before the flush join the group. The group can spend only a shared trip or a live grant common to every caller. It never splits or deduplicates writes. PostgreSQL uses one CTE per caller and counts affected rows via `RETURNING 1` when no rows were requested. See [eligibility and timing](./mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes).
- **Fused capture.** A plan binds one coordinator. During capture and replay, only the runner can dispatch the unified statement. A helper cannot submit an independent plan through `executeUnifiedFusePlan`. Each structural pool or database client must carry the session binding before an operation can run. Capture rejects writes under replay-only guards and reads following writes. A failed raw mutation guard returns its original name during replay.

---

## Conditional plans

The compiler selects input-only alternatives before capture. A bounded independent batch snapshots the input once and reuses it on replay. A database-derived decision follows a different path. Capture records both plain terminal read descriptors under distinct step IDs, even when their SQL strings are equal. PostgreSQL computes `_st_read_branch` once and gates each result with `CASE`. A suppressed result carries a separate sentinel so an empty result stays distinguishable. Replay checks the chosen path before decoding.

Connectors opt into `supportsFlowExpressions` to handle these branches and symbolic counts, choices and arithmetic. A connector without that capability must never receive such a plan for ordinary parameter binding. The compiler only substitutes supported complete values in direct query parameter arrays. It rejects unsupported row-dependent JavaScript that could influence new queries. The default trip budget and the prohibition on interactive transactions apply to every path.

## How PostgreSQL rows reach each caller

A single physical read with no pending guards uses the normal driver query. For concurrent reads, `compilePgReadEnvelope`, `offsetPgParameters` and `stripTrailingSemicolon` combine multiple physical queries into one statement. The connector skips guard reuse planning when the batch has no guards.

Each typed result in a combined statement carries column names, PostgreSQL type identifiers (OIDs) and composite text records. A standalone subquery gets one materialized `_st_rows` CTE so the metadata and records come from the same execution. When a shared read, mutation or fused step already has a CTE, all three projections reference it directly. The `record_send` header of an all-null row supplies field types without converting user values to binary.

| Proxied result                                           | Wire format                                                                              |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Batched read, including a read shared with a guard       | A JSON metadata header, a newline and adjacent records in one text cell                  |
| Fused read or `RETURNING` step without a preceding guard | The same text format                                                                     |
| Fused step gated by a guard                              | Metadata and a record array in JSON. A denied read yields `[]` through a lazy SQL `CASE` |
| Ordinary mutation CTE with `RETURNING`                   | Metadata and a record array in JSON                                                      |

The text format uses `string_agg` to avoid JSON escaping every record. PostgreSQL still constructs the entire cell before returning it, so keep result sizes bounded. Both formats use the same record parser to preserve quoted fields, embedded newlines, delimiters, backslashes, SQL nulls and empty strings. A single fused statement can carry both formats. [The projection tests](../tests/integration/pg-cte-projections.test.ts) compare them with ordinary `pg` and check that a denied guard leaves a dependent read unevaluated.

After alias remapping and primary-key routing, each caller gets its own `getTypeParser(oid, "text")` result or the default `pg.types` parser. Default `int8` and `numeric` remain strings. Timestamps can become `Date` objects. Positional `rowMode: "array"` preserves repeated column names. Drizzle applies its own row mapping. Explicit low-level step projections with `columnCastModes` use their declared JSON or text casts.

### Runtime example with Kysely and Drizzle (1 RTT)

These two reads start together on one PostgreSQL session. `Promise.all` lets the runtime batch them without a decorator or transform.

```ts
const [kyselyOrg, drizzleDeals] = await Promise.all([
  // Object-mode caller (Kysely / raw pg)
  kysely
    .selectFrom("organizations")
    .select(["id", "name", "revenue_cents"])
    .where("id", "=", orgId)
    .executeTakeFirst(),

  // Array-mode caller (official drizzle-orm/node-postgres)
  session.db
    .select({ id: deals.id, title: deals.title })
    .from(deals)
    .where(eq(deals.orgId, orgId)),
]);
```

Both calls share the session's driver. Their row modes and parsers are independent even if a future change makes them eligible for the same underlying read. See `tests/integration/orm-agnostic-pg-kysely.test.ts` for a mixed-client example with a driver recorder.

Use [Eliminating waterfalls at runtime](./eliminating-waterfalls.md) for ordinary queries, guards and mutation plans. See the [optimizer guide](./batch-query-optimizer.md) for optional rewrites. The [experimental compiler guide](./cross-await-fusion.md) covers dependencies across `await`.
