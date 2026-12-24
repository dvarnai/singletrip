# `singletrip` Error Resolution Playbook

## 1. `UnfusableBarrierError`

Thrown at compile time (`transformSingleTripFused`) or symbolic capture time (`executeCompiledFusePlan`) when an operation cannot execute safely inside a single 1-RTT PostgreSQL CTE statement.

### Calls without a replay contract

A call that may run twice is a compilation error. Inspect its source line and arguments. Only mark an audited, repeatable helper with `/* @singletrip-replayable */` immediately before the call. For an effect, move it outside fusion or put `/* @singletrip-barrier */` on a separate statement. Stage count alone never authorizes replay. Trace query parameters to their imported session types. A matching variable name alone is insufficient. Assign only to local variables in the same function and stage. Move writes to objects and captured bindings outside replay. If `assertStandaloneFusePlan` rejects a nested method, put its barrier or stage split in the outer workflow.

### Cause A: Tainted JavaScript Transformation Fed Into a Downstream SQL Parameter

- **Symptom:** `Downstream SQL parameter depends on a JavaScript transformation or coercion of symbolic CTE reference "_st_r0.orgId"` (e.g. ``const key = `ws_${member.orgId}`; await db.select()...where(eq(t.key, key))`` or `member.email.toLowerCase()`).
- **1-RTT Fix:** Move the string/math expression into SQL (e.g. ``sql`'ws_' || ${member.orgId}` `` or `sql\`lower(\${member.email})\``) so the raw `CteColumnToken` passes directly into the query builder without JS coercion.
- **2-RTT Fix (only if expression cannot run in SQL):** Annotate `@fused({ maxStages: 2 })` and insert `/* @singletrip-barrier */ await Promise.resolve();` before the dependent query.

### Cause B: Database `SELECT` After a Mutation (`INSERT` / `UPDATE` / `DELETE`)

- **Symptom:** `Database read after mutation in a 1-RTT fused method would read PostgreSQL's pre-statement MVCC snapshot.`
- **1-RTT Fix:** Append `.returning()` (`RETURNING *`) to the `INSERT` / `UPDATE` / `DELETE` and read columns directly from the returned row instead of re-querying the table.

### Cause C: Non-SQL Async Call (`fetch`, `crypto.subtle`, `argon2`, `bcrypt`, `stripe`) Before a Write

- **1-RTT Fix:** If the external call does not depend on the DB read, move it _before_ the `@fused` method; if it is a post-commit webhook/notification, move it _after_ the `@fused` write (or use eager `await session.verifyContextGuards()` before external side effects).
- **2-RTT Fix (legitimate `READ -> EXTERNAL ASYNC -> WRITE`):** Mark the external statement with `/* @singletrip-barrier */` and use `@fused({ maxStages: 2 })` or `"use singletrip: maxStages=2"`.

### Cause D: Opaque JS Function Inside a Pre-Write `if (...) throw/return` Guard

- **Symptom:** `Guard condition "!canMutate(org)" invokes a non-SQL JavaScript operation on database row "org" before a mutation.`
- **1-RTT Fix:** Inline the boolean comparison (`org.active && org.credits >= cost && ["admin", "owner"].includes(member.role)`) so De Morgan guard lowering compiles it into `_st_g*` SQL CTEs.

### Cause E: N+1 Loop (`for` / `while`) or Dynamic Branch (`if/else` / `switch` / `try/catch`) Containing a DB `await`

- Use a terminal input-only decision, a bounded independent input batch or a SQL-compatible guard selecting two terminal plain reads. Keep those shapes outermost. An opaque conditional return must be rejected even with a replay marker.
- Prefer `ANY($1)`, `pgRelatedRows` or `pgAncestors` for database-dependent loops. Use `pgBulkInsert` only if one insert has the intended semantics. Check permissions and statement triggers before changing the write shape.
- If a loop or conditional feeds a later query parameter, use SQL projection, a supported count, a literal choice or explicit arithmetic on a numeric field. If the application must see the rows first, separate the stages. Never sample a symbolic array.

---

## 2. `RoundTripBudgetExceededError`

- **Symptom:** `Round-trip budget exceeded (allowed: 1, attempted: 2)` with `trips[0].labels` showing what consumed RTT #1.
- **Fixes:**
  1. **Independent reads:** Wrap in `Promise.all([...])` or use `CoalescingRepository` / `DrizzleTableRepository` (or enable Pass 3 schema metadata via `introspectPgSchemaMetadata(pool)` / `{ schema }` in `withDrizzle`).
  2. **Sequential `READ -> CHECK -> READ / WRITE`:** Add `@fused` to the service class/method (or `"use singletrip";` to the handler).
  3. **Eager auth followed by DB write:** Remember `verifyContextGuards()` consumes `1 RTT`; wrap the follow-up DB phase in `session.withAdditionalBudget(1, "post-eager-auth-mutation", ...)`.

---

## 3. `UntransformedFuseError`

- **Cause:** A `@fused` method executed at runtime without build-time or import-time transformation.
- **Fixes:**
  - **Vite / Vitest:** Register `singleTripVitePlugin()` in `vite.config.ts` / `vitest.config.ts`.
  - **esbuild / Cloudflare `wrangler`:** Register `singleTripEsbuildPlugin()`.
  - **Rollup:** Register `singleTripRollupPlugin()`.
  - **Plain Node.js (>= 22.15, no bundler):** Launch with `node --import singletrip/register entry.ts` (or `tsx --import singletrip/register entry.ts`).

---

## 4. `InteractiveTransactionForbiddenError`

- **Cause:** `session.db.transaction(...)`, `kysely.transaction()`, or raw `BEGIN` was called over `SingleTripPgClient`.
- **Fix:** Replace interactive transactions with `session.mutate({ guards, steps })` or a `@fused` method—both execute atomically under a single PostgreSQL CTE snapshot in `1 RTT` with client-generated `generateUuidV7()` IDs.
