# `singletrip` Error Resolution Playbook

## Read the refusal

Use the last relevant `session.inspectPlan().attempts` entry and the typed error's `hint`. A build rejection has a source location and may have no runtime attempt. A budget refusal has `trip: null`. Preserve the one-trip default. Avoid logging application labels, driver messages and parameters externally.

- `budget_exceeded` means a new dispatch needs an allowance. Look for an earlier await or a different budget scope.
- `guards_changed` calls for stable checks registered before work starts. `guard_rejected` requires checking access or business preconditions.
- `mixed_read_write` and `guarded_callback_write` require a decision about dependencies. Checks that authorize a write must gate it in SQL.
- `overlapping_writes` requires independent targets or a combined set-based statement. `batch_too_large` requires a smaller group or a set-based rewrite.
- `query_failed` can follow a driver or decoder error. Verify write state before retrying.
- A missing `guard-read-reuse` is expected with extra conditions and no full primary-key proof. `LIMIT 1` can pick the wrong candidate. A missing `predicate-pushdown` is expected for writes, nullable composite foreign keys or mappings that cannot uniquely identify a parent. Never invent metadata to enable a pass.

## Automatic read guards

1. Confirm middleware and every ORM or repository use the same request session. Registration costs zero trips. One supported read or read batch automatically checks pending guards once in its statement. A new dispatch rechecks them unless eager verification has satisfied them.
2. On `GuardRejectedError`, inspect the first failed guard. A guard needs a returned row to pass. Use `SELECT 1 WHERE …`. A bare boolean projection always returns a row. Confirm tenant filters on each query. A zero-row data result after approval is a valid result.
3. For zero wire calls, check every original SQL statement, including deduplicated followers. Use single trusted non-locking `SELECT` queries with local bind numbering. Avoid `WITH`, comments, locking clauses, `_st_` names and session-changing calls. Verify 100 guards, 1,662 reads and 65,535 total parameters are not exceeded. Check replacements during the window, inconsistent guard binds and scoped budgets.
4. For a route-specific guard or explicit outcome use `readWithGuards`. Check `ok` before using data. In an explicit-only statement, reads can run alongside checks. When direct reads share the statement, context denial rejects those callers and returns a failed explicit outcome. No route-specific check should grant access to unrelated work.

## Automatic write batches

Pending context guards apply to one supported direct write or a whole opted-in group. Confirm the same session registered them before submission. A `GuardRejectedError` spends one trip and names the first failed check. No target rows change. Check statement triggers separately. Successful `verifyContextGuards` clears verified checks unless `retainGuardsForFollowUp` was requested.

1. For a group, confirm the request opts into `batchIndependentWrites` and that all concurrent direct writes are independent, including trigger and constraint effects. Default sessions dispatch writes separately. The opt-in never changes compiled stages.
2. For zero wire calls, check the guarded write shape even for a singleton. Check each guard is a trusted non-locking `SELECT` with local binds. Look for replacement of a queued check, more than 100 guards, a guarded read callback, mixed reads and writes without the separate snapshot flag, an exhausted common allowance, more than 100 combined statements or more than 65,535 parameters. Verify each statement's placeholder numbering independently.
3. For `UnsupportedCapabilityError`, inspect the SQL after ORM generation. Use plain inserts with named columns, or updates and deletes with simple predicates. Only plain inserts may share a target. Look for comments, functions, subqueries, conflict clauses, `MERGE` and `CALL`. Use an explicit supported plan or standalone operation where appropriate.
4. When reads and writes must share a runtime statement, require both `batchIndependentWrites: true` and `allowPreWriteSnapshotReads: true`. Limit reads to plain single-table projections, simple predicates and optional limits or `SELECT 1`. Keep explicit read guards, locks and functions out of these snapshot reads. Pending context guards gate the whole mixed statement. Separate windows recheck pending context guards and each spend a trip. Reads see the original snapshot even when submitted last. An empty result cannot stop a write. Use a context guard or an explicit `session.mutate` plan for permission checks.
5. For extra trips, check for intervening awaits or I/O. `Promise.all` cannot join queries that reach the driver in separate windows. Choose `session.mutate` for fixed membership or named guards. For new column values, prefer `RETURNING`. Sibling steps share the original table snapshot, even in a compiled workflow.
6. Check every caller and the database after an error. SQL errors roll back the statement. A predicate matching zero rows still succeeds and a result decoder can fail after commit. Never automatically resubmit a failed group.

## `RoundTripBudgetExceededError`

The session refused another dispatch. Inspect `session.inspectPlan().attempts` for a `budget_exceeded` entry with `trip: null`. Use `error.history` to find what spent the allowance.

1. **Independent reads.** Start them together with `Promise.all` or group keys in a repository loader. Schema metadata only optimizes work that already shares a batch.
2. **Dependent reads.** Prefer a join or subquery. Ordinary runtime batching cannot see past an awaited result.
3. **Check before a write.** Use a context guard for a shared prerequisite, a condition on the write or `session.mutate({ guards, steps })` for fixed checks and steps. Inspect `RETURNING` for changed rows.
4. **Necessary extra trip.** After a successful eager verification or an external decision, authorize a follow-up once. Use the eager verification follow-up option or `session.withAdditionalBudget(1, reason, action)` and await the work in its scope.

See the [runtime decision table](../../../../docs/semantic-contract.md#the-session-api). Consider the optional experimental compiler when keeping sequential application code is valuable and its dependencies are safe to capture.

## `InteractiveTransactionForbiddenError`

Interactive transactions through the session are forbidden. Express the atomic work in one SQL statement or a `session.mutate` plan. Use `generateUuidV7()` for related client-generated IDs. Each database statement has its own atomicity boundary. A later compiled stage cannot undo an earlier commit.

## Optional compiler errors

### `UnfusableBarrierError`

Thrown at compile time (`transformSingleTripFused`) or symbolic capture time (`executeCompiledFusePlan`) when an operation cannot execute safely inside a single 1-RTT PostgreSQL CTE statement.

#### Calls without a replay contract

A call that may run twice is a compilation error. Inspect its source line and arguments. Only mark an audited, repeatable helper with `/* @singletrip-replayable */` immediately before the call. For an effect, move it outside fusion or put `/* @singletrip-barrier */` on a separate statement. Stage count alone never authorizes replay. Trace query parameters to their imported session types. A matching variable name alone is insufficient. Assign only to local variables in the same function and stage. Move writes to objects and captured bindings outside replay. If `assertStandaloneFusePlan` rejects a nested method, put its barrier or stage split in the outer workflow.

#### Cause A: Tainted JavaScript Transformation Fed Into a Downstream SQL Parameter

- **Symptom:** `Downstream SQL parameter depends on a JavaScript transformation or coercion of symbolic CTE reference "_st_r0.orgId"` (e.g. ``const key = `ws_${member.orgId}`; await db.select()...where(eq(t.key, key))`` or `member.email.toLowerCase()`).
- **1-RTT Fix:** Move the string/math expression into SQL (e.g. ``sql`'ws_' || ${member.orgId}` `` or `sql\`lower(\${member.email})\``) so the raw `CteColumnToken` passes directly into the query builder without JS coercion.
- **2-RTT Fix (only if expression cannot run in SQL):** Annotate `@fused({ maxStages: 2 })` and insert `/* @singletrip-barrier */ await Promise.resolve();` before the dependent query.

#### Cause B: Database `SELECT` After a Mutation (`INSERT` / `UPDATE` / `DELETE`)

- **Symptom:** `Database read after mutation in a 1-RTT fused method would read PostgreSQL's pre-statement MVCC snapshot.`
- **1-RTT Fix:** Append `.returning()` (`RETURNING *`) to the `INSERT` / `UPDATE` / `DELETE` and read columns directly from the returned row instead of re-querying the table.

#### Cause C: Non-SQL Async Call (`fetch`, `crypto.subtle`, `argon2`, `bcrypt`, `stripe`) Before a Write

- **1-RTT Fix:** If the external call does not depend on the DB read, move it _before_ the `@fused` method; if it is a post-commit webhook/notification, move it _after_ the `@fused` write (or use eager `await session.verifyContextGuards()` before external side effects).
- **2-RTT Fix (legitimate `READ -> EXTERNAL ASYNC -> WRITE`):** Mark the external statement with `/* @singletrip-barrier */` and use `@fused({ maxStages: 2 })` or `"use singletrip: maxStages=2"`.

#### Cause D: Opaque JS Function Inside a Pre-Write `if (...) throw/return` Guard

- **Symptom:** `Guard condition "!canMutate(org)" invokes a non-SQL JavaScript operation on database row "org" before a mutation.`
- **1-RTT Fix:** Inline the boolean comparison (`org.active && org.credits >= cost && ["admin", "owner"].includes(member.role)`) so De Morgan guard lowering compiles it into `_st_g*` SQL CTEs.

#### Cause E: N+1 Loop (`for` / `while`) or Dynamic Branch (`if/else` / `switch` / `try/catch`) Containing a DB `await`

- Use a terminal input-only decision, a bounded independent input batch or a SQL-compatible guard selecting two terminal plain reads. Keep those shapes outermost. An opaque conditional return must be rejected even with a replay marker.
- Prefer `ANY($1)`, `pgRelatedRows` or `pgAncestors` for database-dependent loops. Use `pgBulkInsert` only if one insert has the intended semantics. Check permissions and statement triggers before changing the write shape.
- If a loop or conditional feeds a later query parameter, use SQL projection, a supported count, a literal choice or explicit arithmetic on a numeric field. If the application must see the rows first, separate the stages. Never sample a symbolic array.

---

### `UntransformedFuseError`

- **Cause:** A `@fused` method executed at runtime without build-time or import-time transformation.
- **Fixes:**
  - **Vite / Vitest:** Register `singleTripVitePlugin()` in `vite.config.ts` / `vitest.config.ts`.
  - **esbuild / Cloudflare `wrangler`:** Register `singleTripEsbuildPlugin()`.
  - **Rollup:** Register `singleTripRollupPlugin()`.
  - **Plain Node.js (>= 22.15, no bundler):** Launch with `node --import singletrip/register entry.ts` (or `tsx --import singletrip/register entry.ts`).
