# 1-RTT Mutations & Guarded CTEs

## Why Interactive Transactions Are Forbidden

In serverless edge environments (Cloudflare Workers -> Hyperdrive -> PlanetScale), an interactive `db.transaction(async (tx) => { ... })` requires **`2 + N` sequential round trips** (`BEGIN` -> `SELECT` -> `INSERT` -> `UPDATE` -> `COMMIT`) and holds row locks open across network hops.

Calling `session.db.transaction(...)` in `singletrip` immediately rejects with `InteractiveTransactionForbiddenError`. Instead, multi-step writes and preconditions compile into a **1-RTT atomic CTE plan** via `session.mutate({ guards, steps })` using `PgMutationStepFactory` (`session.step.insert`, `session.step.update`, `session.step.delete`), returning typed step builders (`PgInsertStepBuilder`, `PgUpdateStepBuilder`, `PgDeleteStepBuilder`).

---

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
   - Zero heap tuples or WAL records are written.
   - Target `UPDATE` / `DELETE` index scans show `Actual Loops: 0` (`never executed` in `EXPLAIN ANALYZE`) and acquire **zero row locks**.

---

## PostgreSQL CTE Snapshot Rules

All CTEs inside a single `WITH` statement share the **same pre-statement MVCC table snapshot**:

- Step B **cannot** query a base table (`FROM "deals"`) expecting to see rows just inserted by Step A in the same `session.mutate()` call.
- Instead, generate parent IDs upfront on the client with `generateUuidV7()` so parent and child steps share the UUID in memory before sending the 1-RTT CTE.
- Upserts (`onConflictDoNothing` and `onConflictDoUpdate`) and partial/full `.returning()` projections are supported in both guarded and unguarded plans.
