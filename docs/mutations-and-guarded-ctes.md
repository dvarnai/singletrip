# 1-RTT Mutations & Guarded CTEs

## Why Interactive Transactions Are Forbidden

In serverless edge environments (Cloudflare Workers -> Hyperdrive -> PlanetScale), an interactive `db.transaction(async (tx) => { ... })` requires **`2 + N` sequential round trips** (`BEGIN` -> `SELECT` -> `INSERT` -> `UPDATE` -> `COMMIT`) and holds row locks open across network hops.

Calling `session.db.transaction(...)` (or `kysely.transaction()` / `BEGIN` over `SingleTripPgClient`) in `singletrip` immediately rejects with `InteractiveTransactionForbiddenError`. Instead, multi-step writes and preconditions compile into a **1-RTT atomic CTE plan** via `session.mutate({ guards, steps })`:

- **First-Party Drizzle (`singletrip/drizzle`):** `PgMutationStepFactory` (`session.step.insert`, `session.step.update`, `session.step.delete`) returns typed step builders (`PgInsertStepBuilder`, `PgUpdateStepBuilder`, `PgDeleteStepBuilder`).
- **ORM-Agnostic Raw SQL & Kysely (`singletrip/pg`):** `PgRawStepFactory` (`pgSession.step.raw({ kind, unguarded, guarded })`) compiles parameterized `pgSql` fragments or Kysely write queries into guarded CTE steps with zero Drizzle dependency.
- **Universal `guards` Input:** Every guard in `session.mutate({ guards, steps })` accepts a Drizzle query builder, a Kysely query builder, or a `pgSql` / `{ sql, params }` object directly via `normalizeQuerySource`—no `.toSQL()` or `.compile()` calls needed.
- **Direct Driver Writes (`SingleTripPgClient`):** Single unguarded writes executed directly through `pgSession.db.query("INSERT ...")`, Drizzle `session.db.insert(...)`, or Kysely `kysely.insertInto(...).execute()` consume `1 RTT` from the session budget, and automatically reject if unverified context guards exist on the session (preventing accidental auth bypasses).

## Choosing how to run a `WITH` statement

`classifyPgStatement` checks the command that starts each CTE body and the outer command. Leading comments, string literals and quoted identifiers do not count as commands. A `SELECT` with `FOR UPDATE OF … SKIP LOCKED`, `NOWAIT` or `FOR NO KEY UPDATE` remains a read. It can share a batch and returns its rows. The lock ends with the PostgreSQL statement, so a later driver call cannot rely on it.

| SQL shape                                                          | Execution                                                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Read-only CTEs with an outer `SELECT`                              | Use `db.query` in a batch or a fused method.                                                                              |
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

Use `pgBulkInsert` from `singletrip/pg` for one parameterized `INSERT`. Generate UUIDv7 keys before assembling the rows. A request flag can skip the statement entirely.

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

All CTEs inside a single `WITH` statement share the **same pre-statement MVCC table snapshot**:

- Step B **cannot** query a base table (`FROM "deals"`) expecting to see rows just inserted by Step A in the same `session.mutate()` call.
- Instead, generate parent IDs upfront on the client with `generateUuidV7()` so parent and child steps share the UUID in memory before sending the 1-RTT CTE.
- Upserts (`onConflictDoNothing` and `onConflictDoUpdate`) and partial/full `.returning()` projections are supported in both guarded and unguarded plans.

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
