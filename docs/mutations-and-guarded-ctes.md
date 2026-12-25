# 1-RTT Mutations & Guarded CTEs

**Start with a direct write.** One supported ORM or SQL write automatically includes pending context guards in its single round trip. Put a condition that must hold at update time in `WHERE` and check `RETURNING`.

- **The group or its checks matter.** Use `session.mutate({ guards, steps })` for route-specific checks, named outcomes or an exact set of atomic steps.
- **The writes are independent.** [Opt into batching](#automatic-batching-of-independent-writes) only if the writes may run in either order and commit together. `Promise.all` alone leaves them separate.
- **The response needs an independent read of the old state.** Enable the [second opt-in](#pre-write-snapshot-reads) as well. If the read decides whether a write runs, use a predicate or a guard.

These are [runtime choices](./semantic-contract.md#the-session-api). The runtime builds the SQL for `session.mutate` directly. It needs no TypeScript transform or `@fused`.

## Why Interactive Transactions Are Forbidden

In serverless edge environments (Cloudflare Workers -> Hyperdrive -> PlanetScale), an interactive `db.transaction(async (tx) => { ... })` requires **`2 + N` sequential round trips** (`BEGIN` -> `SELECT` -> `INSERT` -> `UPDATE` -> `COMMIT`) and holds row locks open across network hops.

Calling `session.db.transaction(...)` (or `kysely.transaction()` / `BEGIN` over `SingleTripPgClient`) in `singletrip` immediately rejects with `InteractiveTransactionForbiddenError`. Instead, multi-step writes and preconditions compile into a **1-RTT atomic CTE plan** via `session.mutate({ guards, steps })`:

- **First-Party Drizzle (`singletrip/drizzle`):** `PgMutationStepFactory` (`session.step.insert`, `session.step.update`, `session.step.delete`) returns typed step builders (`PgInsertStepBuilder`, `PgUpdateStepBuilder`, `PgDeleteStepBuilder`).
- **ORM-Agnostic Raw SQL & Kysely (`singletrip/pg`):** `PgRawStepFactory` (`pgSession.step.raw({ kind, unguarded, guarded })`) compiles parameterized `pgSql` fragments or Kysely write queries into guarded CTE steps with zero Drizzle dependency.
- **Universal `guards` Input:** Every guard in `session.mutate({ guards, steps })` accepts a Drizzle query builder, a Kysely query builder, or a `pgSql` / `{ sql, params }` object directly via `normalizeQuerySource`—no `.toSQL()` or `.compile()` calls needed.
- **Direct driver writes.** Raw pg, Drizzle and Kysely use the same guard handling when they send SQL through the session's `SingleTripPgClient`.

## Automatic context guards

Register a check and issue the write on the same request session. The check passes if its query **returns at least one row**. Use `SELECT 1 WHERE …`. A bare `SELECT false` returns a row and passes.

```ts
import { pgSql, type PgSingleTripSession } from "singletrip/pg";

export async function renameOrganization(
  session: PgSingleTripSession,
  userId: string,
  orgId: string,
  name: string,
) {
  session.addContextGuard(
    "auth:admin",
    pgSql`SELECT 1 FROM members
          WHERE id = ${userId} AND org_id = ${orgId} AND role = 'admin'`,
  );
  return session.db.query<{ id: string }>(
    "UPDATE organizations SET name = $1 WHERE id = $2 RETURNING id",
    [name, orgId],
  );
}
```

Registration costs zero trips. In one statement PostgreSQL checks the guards in order, stops at the first failure and gates every write on the combined result. An update or delete keeps its original `WHERE` predicate. An insert selects its input rows only if all checks pass. Scope the target rows to the same tenant as the guard.

- **Allowed.** Each caller gets its own result, including `rowCount` and any `RETURNING` rows. A write matching zero rows still succeeds.
- **Denied.** No target rows change. Every caller in the statement rejects with `GuardRejectedError` naming the first failed check. This spends one trip. Statement-level triggers can still run on zero rows. See [guard lifetimes and HTTP errors](./auth-and-middleware.md#write-only-endpoints).
- **Unsupported.** The session rejects the whole window before spending a trip. It never removes the check, retries the write or runs a separate authorization query.

While guards are pending, utility commands and `SELECT INTO` are rejected. Even a single guarded write must fit the [write grammar](#which-writes-can-share-a-trip). In guarded multi-row inserts, use uncast parameters, plain strings or `NULL`. A column can use `DEFAULT` if every row uses it. PostgreSQL resolves the omitted defaults. A missing `INSERT` privilege on one of those columns blocks the whole statement and rejects callers with `UnsupportedCapabilityError` after one trip. For more complex writes use an explicit [guarded raw step](#orm-agnostic-raw--kysely-mutation-steps-pgrawstepfactory--pgsql) where supported.

Use trusted, read-only guard queries. Automatic guards accept one non-locking `SELECT` per check, including joins, `EXISTS` and expressions such as `now()`. Keep functions side-effect free. The validator rejects comments, `WITH`, `SELECT INTO`, locking clauses, reserved `_st_` identifiers and unsupported tokens. Bind data as parameters. Up to 100 guards can accompany up to 100 writes and snapshot reads combined. The 65,535 parameter limit includes every guard.

## Automatic batching of independent writes

By default, each direct write dispatches separately. Set `sessionOptions: { batchIndependentWrites: true }` on a request session to batch concurrent writes automatically. See the [complete runtime example](./eliminating-waterfalls.md#start-independent-writes-together). No compiler, annotations or mutation descriptors are needed.

Enable this only when **every concurrent direct write on this session can run in either order, use the same snapshot and succeed or fail together**. Check any effects of triggers, defaults, partitions, inheritance, views, custom types or operators, row policies and cascading constraints. SQL text alone cannot establish those facts. The option leaves the default `maxRoundTrips: 1` unchanged.

### Which writes can share a trip?

Start calls together, for example with `Promise.all`. Raw pg calls, Drizzle builders and Kysely queries using the same session's pool can share the window. SingleTrip checks the SQL each builder emits. It copies the bound parameter list at submission. Keep individual values such as objects, arrays, dates and buffers unchanged until the calls settle.

| Shape                                                               | Accepted in an automatic group                                                                                                                              |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INSERT INTO t (a, b) VALUES ($1, $2)`                              | One or more value lists with explicit column names. Multiple plain inserts can share a table. Every insert executes, even with identical inputs.            |
| `UPDATE stock SET units = units - $1 WHERE id = $2 AND units >= $1` | Simple assignments, including increments and decrements of the assigned column. Requires a `WHERE` clause.                                                  |
| `DELETE FROM jobs WHERE id = $1`                                    | Requires a `WHERE` clause. Each update or delete needs a distinct target from every other write. Even different bound keys on the same table are rejected.  |
| `RETURNING`                                                         | Optional. Use `*`, `table.*`, or a list of target columns or `1` with optional `AS` aliases. Each caller gets its own rows, command and affected row count. |

Use bound parameters, plain literals or `DEFAULT` in values and assignments. Supported parameter casts are `uuid`, `text`, `int`, `integer`, `int4`, `bigint`, `int8`, `bool`, `boolean` and `numeric`. Predicates can use simple column comparisons to values or `IS [NOT] NULL` joined by `AND`, with up to 16 levels of parentheses. Use simple or double-quoted identifiers up to 63 UTF-8 bytes, optional schema qualification and no table aliases. The `_st_` prefix is reserved.

A group can contain up to 100 statements including any snapshot reads and 65,535 parameters. Number each query's placeholders from `$1` without gaps. A trailing semicolon is fine. Comments, function calls, subqueries, `WITH`, `INSERT … SELECT`, `ON CONFLICT`, `UPDATE … FROM`, `DELETE … USING`, `MERGE` and `CALL` are outside the group grammar. With batching enabled, a lone write without pending context guards or snapshot reads uses a standalone driver command.

### Pre-write snapshot reads

Set **both** `batchIndependentWrites: true` and `allowPreWriteSnapshotReads: true` in `sessionOptions` to include simple, independent reads in the write statement. The second flag alone is a configuration error. Both flags default to off. A read-only window still uses the read optimizer and automatically includes any pending context guards.

- A mixed window can select target columns, optionally with `AS` aliases, a standalone `*` or `table.*`, or `1` from one table. `SELECT 1` also works without a table. The same simple `WHERE` predicates as writes are supported, plus an optional integer or parameterized `LIMIT`. No joins, table aliases, ordering, aggregates, functions, subqueries, comments, `WITH` or locking clauses.
- A read can reference a table that a sibling write changes. It sees the original table snapshot, even if the write was submitted first. `RETURNING` exposes changed rows. A fresh table read needs a later trip. See the [stock adjustment example](./eliminating-waterfalls.md#read-the-pre-write-snapshot).
- A read returning zero rows cannot cancel a write. Pending context guards gate both the writes and the snapshot reads in that statement. Use `session.mutate` for route-specific prerequisites. Explicit read guards and guarded read loaders cannot join. [Standalone reads](./auth-and-middleware.md#automatic-read-guards) also apply pending context guards automatically. A SQL error in any read or write rolls back the entire statement.
- The combined statement and parameter limits cover every call. Mixed batches preserve individual results without deduplication, and every write must pass the group checks even when only one write is present.

### Failure and timing

- The batch covers calls that reach the same coordinator before eight quiet microtasks elapse. Awaiting a result, doing I/O, or preparing more work later can create another group. `Promise.all` cannot guarantee atomicity across windows. Use an explicit `session.mutate` when membership must be fixed in advance.
- A mixed window without the snapshot opt-in, an unsupported group or guard, or a missing common trip allowance rejects the group before dispatch. The runtime never splits or retries it. Writes inside guarded read callbacks remain forbidden. Explicit mutation plans and compiled stages dispatch separately.
- A database error rejects every caller and rolls back the statement. A predicate matching zero rows is a successful write with `rowCount: 0`. Other writes still run. If that would be wrong, enforce the condition with a guard or a single SQL operation.
- Result parsing happens after execution. A throwing custom field parser rejects that caller alone and the changes may already be committed. Check the outcome before retrying.

## Choosing how to run a `WITH` statement

`classifyPgStatement` checks the command that starts each CTE body and the outer command. Leading comments, string literals and quoted identifiers do not count as commands. Without pending context guards, a `SELECT` with `FOR UPDATE OF … SKIP LOCKED`, `NOWAIT` or `FOR NO KEY UPDATE` remains a read. It can share a batch and returns its rows. The lock ends with the PostgreSQL statement, so a later driver call cannot rely on it.

| SQL shape                                                          | Execution                                                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Read-only CTEs with an outer `SELECT`                              | Without pending context guards, use `session.db.query` in a read batch. Automatic read guards reject `WITH`.              |
| A CTE containing a write, even if the outer query is a `SELECT`    | Use a standalone `db.query`. PostgreSQL requires the data-changing CTE at the top level.                                  |
| Read-only CTEs followed by an outer `INSERT`, `UPDATE` or `DELETE` | Use a standalone `db.query`, or supply an explicit guarded raw mutation step. Put the guard predicate on the outer write. |
| `MERGE`                                                            | Use a standalone `db.query`. PostgreSQL 16 cannot nest it in a generated CTE.                                             |

For example, this statement debits credits and projects only the changed rows. It costs one mutation trip. The returned command is `SELECT`.

```ts
const result = await pgSession.db.query(
  `WITH debited AS (
     UPDATE organizations
     SET credits = credits - 1
     WHERE id = $1 AND credits > 0
     RETURNING id, credits
   )
   SELECT id, credits FROM debited`,
  [orgId],
);
```

These standalone writes preserve the driver's row count, column order in array mode, and per-query parsers. They require a free trip and no pending context guards. If a separate authorization check is appropriate, [verify guards eagerly](./auth-and-middleware.md) and explicitly authorize the follow-up trip. For an atomic check and write, use `session.mutate` with the guarded steps below.

`SingleTripPgClient` rejects `WITH` writes and `MERGE` during fusion before dispatch. It also rejects multiple statements in one query and `WITH` syntax it cannot classify. The raw step factory rejects data-changing CTE bodies and `MERGE` in either builder because both builders must produce nestable SQL. `injectPgWriteGuardPredicate` raises `UnsupportedCapabilityError` when it cannot insert a guard. Supply a guarded builder for a supported outer write, or split the work into ordinary guarded steps.

---

## Bulk inserts and stored procedures

Use `pgBulkInsert` from `singletrip/pg` for one parameterized `INSERT`. Generate UUIDv7 keys before assembling the rows. At runtime, check any request flag before calling `session.db.query(pgBulkInsert(...))`. The same helper also works inside the optional [experimental compiler](./cross-await-fusion.md). The directive in this example opts the function into compilation. Omit it for ordinary runtime use.

```ts
import { pgBulkInsert, type PgSingleTripSession } from "singletrip/pg";

export async function insertTasks(
  s: PgSingleTripSession,
  enabled: boolean,
  rows: readonly (readonly [string, string])[],
) {
  "use singletrip";
  if (enabled) {
    return s.db.query(
      pgBulkInsert({
        table: "tasks",
        columns: ["id", "title"],
        rows,
        returning: ["id"],
      }),
    );
  }
  return null;
}
```

Supply a fixed table, optional schema, distinct columns, 1–1,000 dense positional rows and at most 65,000 values. Each row has one value per column. Allowed inputs are strings, finite numbers, booleans, bigints and null. Skip empty batches in application code. Choose a nonempty `returning` list to observe affected rows. A single insert statement can have different trigger, conflict and error behavior from a sequence of inserts. The compiler never combines a variable write loop automatically.

For a decision that needs database data, use a guard or a conditional write predicate. Put concurrency-sensitive checks on the mutation itself. A guarded statement can still run statement-level triggers when it changes zero rows. Use a pre-capture input decision if the statement itself must be absent. For a database-dependent decision requiring different writes or imperative read-after-write logic, consider an audited stored procedure.

Use `pgProcedure` only with the direct `PgSingleTripSession.db.query` API outside a compiled workflow. For an existing `app.advance_total(steps integer, INOUT result integer)` procedure, call `await s.db.query(pgProcedure({ schema: "app", name: "advance_total", values: [3, 0] }))`. The response has command `CALL` and includes the output row where the procedure produces one.

- The application deploys and audits the procedure separately. Review authorization, concurrency, error handling, transaction behavior, triggers, runtime bounds and permissions in its body. SingleTrip supplies no generated procedure or client-side transaction.
- Supply fixed schema and procedure names (1–63 UTF-8 bytes each), with up to 100 positional parameters. Use `null` for an `OUT` placeholder. Values are bound separately.
- A top-level `CALL` consumes one mutation trip. It cannot run via `asPgPool()`, a mutation step, a guarded read, capture or replay, or with pending context guards. If authorization must happen in that same trip, enforce it inside the audited operation. Eager verification followed by a procedure requires a separately budgeted trip.

## Anatomy of a Compiled Guarded CTE

`compilePgMutationPlan` compiles context guards, route guards, and write steps into one atomic PostgreSQL `WITH` statement:

```sql
WITH
  -- Guards chain lazily via CASE WHEN in declaration order
  "_st_g0" AS (
    SELECT EXISTS(<auth session query>) AS "ok"
  ),
  "_st_g1" AS (
    SELECT CASE
      WHEN "_st_g0"."ok" THEN EXISTS(<workspace role query>)
      ELSE false
    END AS "ok"
    FROM "_st_g0"
  ),
  "_st_g2" AS (
    SELECT CASE
      WHEN "_st_g1"."ok" THEN EXISTS(<domain quota query>)
      ELSE false
    END AS "ok"
    FROM "_st_g1"
  ),
  "_st_guard_summary" AS (
    SELECT (SELECT "ok" FROM "_st_g2") AS "all_passed"
  ),

  -- Write steps gate execution on _st_guard_summary.all_passed
  "_st_s0" AS (
    INSERT INTO "deals" ("id", "org_id", "owner_id", "title", "amount_cents")
    SELECT $5, $6, $7, $8, $9
    WHERE (SELECT "all_passed" FROM "_st_guard_summary")
    RETURNING "id", "org_id", "owner_id", "title", "amount_cents", "created_at"
  ),
  "_st_s1" AS (
    UPDATE "organizations"
    SET "credits" = "organizations"."credits" - 1
    WHERE "organizations"."id" = $10
      AND (SELECT "all_passed" FROM "_st_guard_summary")
    RETURNING "credits"
  )
SELECT
  (SELECT "all_passed" FROM "_st_guard_summary") AS "ok",
  json_build_array(
    (SELECT "ok" FROM "_st_g0"),
    (SELECT "ok" FROM "_st_g1"),
    (SELECT "ok" FROM "_st_g2")
  ) AS "guards",
  ...
```

---

## Short-Circuit Execution Guarantees

When an early guard fails (for example `"_st_g0"` session validation returns `false`):

1. **Downstream Guards Short-Circuit (`CASE WHEN`):** Because PostgreSQL evaluates `CASE WHEN` lazily, `"_st_g1"` and `"_st_g2"` jump straight to `ELSE false`—their `EXISTS(...)` subqueries are **never executed** (an unauthenticated request never probes tenant or quota tables). `PostgresConnector` reports the exact guard that tripped (`failedGuards: ["auth:session_active"]`).
2. **Write Steps Short-Circuit (`One-Time Filter`):** PostgreSQL plans `(SELECT "all_passed" FROM "_st_guard_summary")` as an `InitPlan` inside a gating `Result` node (`One-Time Filter`) above every `INSERT`, `UPDATE`, and `DELETE` scan:
   - No target rows pass the guard. Statement-level triggers may still run and produce their own effects.
   - Target `UPDATE` / `DELETE` index scans show `Actual Loops: 0` (`never executed` in `EXPLAIN ANALYZE`) and acquire **zero row locks**.

---

For raw `SingleTripPgClient` writes with `RETURNING`, proxied results preserve the same PostgreSQL text parsers as proxied reads. This also applies to the returned steps in a transformed plan. Low-level step factories retain their explicit projection and decoder settings.

## PostgreSQL CTE Snapshot Rules

`session.mutate` emits one `WITH` statement. PostgreSQL gives the sibling steps the **same pre-statement table snapshot** automatically. There is no snapshot option or guaranteed step order. The same rule applies to automatic write batches and each compiled stage. [PostgreSQL documents how data-modifying CTEs share results](https://www.postgresql.org/docs/16/queries-with.html#QUERIES-WITH-MODIFYING).

For example, after `UPDATE accounts SET balance = balance - $1 … RETURNING balance`, read the new balance from that write's result. A sibling `SELECT balance FROM accounts …` sees the old balance. An explicit SQL statement can read from a write's `RETURNING` CTE directly, as in the debit example above. `session.mutate` does not feed one named step's returned rows into another step automatically. A fresh base-table read requires another statement and a budgeted trip.

For explicit plans, keep these constraints in mind.

- Avoid modifying the same row twice in a statement. PostgreSQL cannot guarantee which change wins.
- Generate parent IDs upfront on the client with `generateUuidV7()` so parent and child steps share the UUID in memory before sending the 1-RTT CTE.
- Upserts (`onConflictDoNothing` and `onConflictDoUpdate`) and partial/full `.returning()` projections are supported in explicit Drizzle mutation plans with or without guards. Automatic guarded writes reject upserts.

---

## ORM-Agnostic Raw & Kysely Mutation Steps (`PgRawStepFactory` + `pgSql`)

When using `singletrip/pg` without Drizzle, construct atomic guarded mutation steps via `pgSession.step.raw(...)` and `pgSql`:

```ts
import { pgSql } from "singletrip/pg";

const outcome = await pgSession.mutate({
  guards: {
    "domain:has_credits": pgSql`
      SELECT 1 FROM "organizations" WHERE "id" = ${orgId} AND "credits" > 0
    `,
  },
  steps: {
    debit: pgSession.step.raw<{ id: string; credits: number }>({
      kind: "update",
      unguarded: pgSql`
        UPDATE "organizations"
        SET "credits" = "credits" - 1
        WHERE "id" = ${orgId}
        RETURNING "id", "credits"
      `,
      guarded: (guardSql) =>
        pgSql`UPDATE "organizations" SET "credits" = "credits" - 1 WHERE "id" = ${orgId} AND ${pgSql.raw(guardSql)} RETURNING "id", "credits"`,
    }),
  },
});
```
