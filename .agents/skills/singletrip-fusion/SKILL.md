---
name: singletrip-fusion
description: >-
  Design, refactor or review SingleTrip application workflows for safe PostgreSQL
  query fusion. Use when organizing repository calls, choosing replay annotations,
  protecting writes, or deciding where to split a workflow into database trips.
---

# Organizing SingleTrip calls

Start with the business outcome. Identify which rows authorize each write, which values depend on earlier results, and what must happen exactly once per invocation. Preserve those dependencies, error paths and the required consistency even if the workflow needs another trip.

Start with `session.db` and share the request session. For an ordinary runtime repository, `QuerySession<PgSingleTripSession>` or `QuerySession<DrizzlePgSession<typeof schema>>` exposes only `db` and `coalesce` in TypeScript. This still permits writes through the handle. Use the full session at the request boundary and a recognized receiver type inside compiled code. Reserve explicit plans for named outcomes and checks. Keep the compiler experimental and opt-in.

## Choose a shape

- **Independent reads** — Start them together on one request session. Use `Promise.all([a(), b()])` before awaiting either one. Runtime batching alone often suffices. Replace a loop of lookups with a bulk predicate or a repository batch.
- **Middleware auth** — Register `session.addContextGuard(name, query)` before starting work. Use ordinary supported reads or writes on the same session. Pending checks run once per statement and gate every data query, including repository reads and opted-in snapshot reads. Denial throws `GuardRejectedError`. No special read wrapper, preliminary query or compiler is required. Verify eagerly before privileged external side effects.
- **Independent writes without compilation** — The default dispatches each direct write separately. Enable `sessionOptions: { batchIndependentWrites: true }` only for a request whose concurrent writes can run in either order on one snapshot and commit or fail together. Start eligible writes together via `Promise.all` on the same session. Check triggers, defaults, partitions, constraints and application invariants. Use `session.mutate` when exact group membership matters.
- **A read controls a write** — Register a context guard for a shared prerequisite. Use `session.mutate({ guards, steps })` for route-specific checks or named outcomes. Put a concurrency condition directly in the write where possible. A snapshot read never authorizes or gates a sibling write.
- **Independent reads of the pre-write state** — Only when the caller can see the original data and the write should run even on an empty result, set `allowPreWriteSnapshotReads: true` alongside `batchIndependentWrites: true`. Start both calls together on one session. A same-table `SELECT` sees the old snapshot, and `UPDATE … RETURNING` reports the new value.
- **Experimental fusion for sequential code** — Put the sequence in one outer `@fused` async method or start an async block with `"use singletrip";`. Keep HTTP responses and unrelated work outside it. Run the compiler before erasing TypeScript, decorators or marker comments.
- **Known SQL plan** — Consider `session.mutate` with guards and named steps when the application can express the dependency entirely in SQL. Use client-generated UUIDv7 IDs for related inserts. Interactive transactions are forbidden on the proxy.
- **Dynamic work** — Identify whether the decision depends on an input, a database result or an external effect. Check the supported shapes below first. Keep the one-trip default. Budget the smallest necessary extra scope with `session.withAdditionalBudget(1, "reason", callback)` outside fusion.

## Check a protected read

- Keep guard builders stable and data queries tenant-scoped. A guard passes if it returns a row. Do not use a bare `SELECT false` for denial. Start independent queries together, including through repositories that use this session. Automatic checks run once per batch and repeat on later trips while pending.
- Use one trusted non-locking `SELECT` per check and read. Joins, aggregates, nested selects and `ANY($1::uuid[])` work. Omit comments, locking clauses, `WITH`, reserved `_st_` identifiers and side-effecting expressions. Inspect the emitted SQL for every original read, including duplicates. Stay within 100 checks, 1,662 reads and 65,535 total parameters. Mixed read/write windows have narrower limits below.
- Use `session.readWithGuards(guards, load)` for extra route-specific checks or to handle an explicit outcome. Keep callbacks read-only and check `outcome.ok`. In an explicit-only group the data SQL can run alongside the checks. If authorization must precede an unsupported query, verify eagerly and budget the next trip only if the separate snapshot is acceptable.

## Check a runtime write batch

- Apply the same SQL restrictions to a lone direct write when guards are pending. Use up to 100 trusted, read-only, non-locking `SELECT` guards. Each passes on any returned row. Write `SELECT 1 WHERE …` because `SELECT false` passes. Scope target rows to the same tenant. For guarded multi-row inserts bind values without casts and use `DEFAULT` consistently down a column. If unsupported, use an explicit guarded plan and apply the supplied predicate in every raw step. Never remove an auth check to make a write fit.

- Use plain `INSERT … VALUES` with named columns or targeted `UPDATE` and `DELETE` with simple predicates. Only plain inserts may share a table. Use client-generated UUIDv7 keys. Group at most 100 statements including snapshot reads and 65,535 parameters including guards. Inspect actual ORM SQL for unsupported expressions, subqueries, comments, upserts or top-level statements. The runtime refuses an unsupported group before dispatch.
- With only the write flag, keep reads and writes out of the same runtime window. With both flags, allow only simple one-table selects with optional predicates and limits or `SELECT 1`. Explicitly guarded and locking reads, subqueries, joins, aggregates and functions must stay out of automatic write batches. A read that must authorize a write needs a SQL predicate, a guard or a supported compiled check. A zero-row write does not cancel its siblings. Read new values from `RETURNING` or explicitly budget another trip for a fresh table snapshot.
- Check `session.metrics()` and actual wire calls. Expect one `mutation-plan` record with guard labels first, followed by one label per write and any snapshot reads. Awaiting a result first breaks the group. No batching option relaxes pending guards, bypasses compiler checks or enables transactions.

## Arrange a fused method

1. Create the session before entering the workflow. Use typed session clients for raw SQL or Drizzle, or Kysely wired to that session’s pool. Keep all steps on the same coordinator.
2. Prefer directly awaited or returned queries. Use separate statements for reads and writes. Keep mixed read/write `Promise.all` calls out of the stage. Use specialized branches and batches only as the outer workflow.
3. Put authorization and validation **before** the first write. Prefer top-level `if` checks with a direct `throw` or `return`. Compare row fields directly or store a supported comparison in a `const`. For emptiness, keep `r` or `rows` in scope and test `r.rowCount < 1` or `rows.length === 0`. Project `COUNT(*)::int` when a precise count matters. During capture the fields are symbolic. Move transformations into SQL or wait for real rows in a later stage.
4. Bind raw values as parameters. Use the promise overload with an array of parameters. Keep query text in a literal or `const`. For Drizzle raw `execute`, only a static `sql` template is inferred. Carry row fields into later predicates. Put concurrency-sensitive conditions on the write itself and use `RETURNING` to observe changed rows. A later SELECT in the same statement sees the earlier snapshot.
5. Send notifications, log and update shared state after the workflow, or use a trailing barrier. Verify lazy context guards eagerly with `session.verifyContextGuards(...)` before privileged effects that precede database work. Use an outbox or idempotency key if retries could repeat an effect.

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function reserveStock(
  session: PgSingleTripSession,
  actorId: string,
  itemId: string,
) {
  "use singletrip";
  const {
    rows: [member],
  } = await session.db.query<{ org_id: string; active: boolean }>(
    "SELECT org_id, active FROM members WHERE id = $1",
    [actorId],
  );
  if (!member) {
    return null;
  }
  if (!member.active) {
    return null;
  }
  const changed = await session.db.query<{ available: number }>(
    "UPDATE stock SET available = available - 1 WHERE id = $1 AND org_id = $2 AND available > 0 RETURNING available",
    [itemId, member.org_id],
  );
  return changed.rows[0] ?? null;
}
```

Check the returned row in the ordinary caller and send a receipt only on success. A missing member, a different organization or depleted stock must leave inventory unchanged.

## Pick the narrowest replay contract

Capture and replay can run JavaScript twice. Captured SQL executes once per reached stage. Inspect the complete helper, including callbacks, constructors, getters, nested calls and overrides.

- Start without an annotation for recognized session queries and visible repository methods with immutable locals, straight-line reads **or** one write and simple row projections. Delegation and literal `Promise.all` lists of reads can also be inferred. Expose concrete types and the real source path before adding exceptions. Prefer ordinary data properties to getters and keep driver callbacks outside fusion.
- Import decorators from `singletrip`. Use `@replayable` for an audited deterministic helper and `@replayable({ writes: true })` for an audited helper that captures writes. Class-level `@replayable` covers construction and eligible inherited lookups. Audit custom methods separately.
- Use `@barrier` on an effectful method. Call it in its own top-level statement, with database calls and argument preparation already complete. Keep barriers and stage transitions in the outer workflow.
- For a standalone helper or unavailable declaration, place the corresponding comment at the individual call, e.g. `await /* @singletrip-replayable */ lookup(id)`, `await /* @singletrip-replayable write */ apply(id)` or `/* @singletrip-barrier */ await publish(row)`. Nested calls still need checking. Never grant replay permission just to satisfy the compiler.

## Choose a safe branch or loop

- **Known before capture** — Use a terminal `if` with fallback, ternary or `switch` with a default and no fallthrough. Test a request input or stable flag. Return one recognized query or a literal on each path. Pick this form to skip a write completely. Never hide a conditional query behind an opaque replayable call.
- **Independent input keys** — Prefer `ANY($1)` for a set. Use `return Promise.all(ids.map(id => s.db.query("SELECT id FROM tasks WHERE id=$1", [id])))` or `for (const id of ids)` with one simple read per item when preserving input positions matters. Use a typed dense array of at most 100 scalars. A visible repository with one such read also works. No nested loops, per-item writes or custom callbacks.
- **Decision from database rows** — Guard missing rows first. Test a first-row field in SQL and return one of two plain raw `SELECT` calls. Both descriptors must be safe to construct. Use deterministic ordering. Avoid custom decoders in predicates. For a direct query parameter, use a supported literal choice, named row count or simple numeric arithmetic. Verify the default driver type, especially for bigint and numeric strings.
- **Work across rows** — Import `pgRelatedRows` for bounded children or `pgAncestors` for a depth- and row-limited parent chain from `singletrip/pg`. Push aggregations into SQL. A capture-time loop over symbolic rows cannot supply a reliable parameter or query count.
- **Writes** — Use `pgBulkInsert` for one insert with client-generated IDs and 1–1,000 positional rows (at most 65,000 values). Check trigger and failure semantics. A SQL guard can prevent row changes while statement triggers still fire. Use direct `session.db.query(pgProcedure(...))` outside fusion only for a separately deployed, audited procedure with no pending guards. Review its authorization and concurrency contract.

## When one trip cannot preserve behavior

- Use `@fused({ maxStages: 2 })` or `"use singletrip: maxStages=2";` for a fresh read after a write, a JavaScript-only guard before a mutation, or an external barrier between queries. A barrier before a write also requires explicit stage capacity. A trailing effect needs no extra database trip.
- For an external decision between a lookup and an update, authorize the lookup, run the decision in a barrier, then check its result before writing. Recheck mutable permissions on the write because the first snapshot is no longer current. A SQL guard can consume a trip even when it prevents a write.
- Stage limits only permit splits. They never authorize unsafe calls. Persisted work in an earlier stage survives a later failure. If partial success is unacceptable, redesign the operation as an atomic guarded statement or use an appropriate transaction boundary outside SingleTrip.
- When a helper mixes reads and writes, expose the individual operations to the workflow before considering an audited contract. If a method cannot be audited or the transform cannot run, use explicit batching, a guarded plan or a named extra trip. Keep external effects outside replay.

## Inspect runtime work

Read `session.inspectPlan()` after settling the calls. Check the planned guards, operation labels, selected optimizer passes and charged trips. A rejected attempt can spend zero trips. Follow its `diagnostic.hint` while preserving the original guard and snapshot requirements. A planned write can be skipped. Verify the persisted data independently.

Keep the [session contract](../../../docs/semantic-contract.md) distinct from implementation details. Never depend on a microtask count or a particular rewrite for correctness. For optimizer changes, compare plain PostgreSQL against enabled and disabled passes. In a checkout, run `npm run audit:complexity` before widening the compiler or scheduler. Review the [complexity audit](../../../docs/complexity-audit.md) for the decisions behind those boundaries.

## Verify the decision

Use `analyzeSingleTripFusion(source, { fileName })` from `singletrip/compiler` on the original TypeScript, or `npm run --silent inspect:fusion -- path/to/workflow.ts` in a SingleTrip checkout. Check each intended target, the estimated stages and the lines that explain a split. For a rejected repository call, inspect the reported statement inside the method as well as its caller. An estimate excludes external I/O and depends on which stages are reached.

Exercise success, denied access, missing rows and failed write predicates against disposable PostgreSQL. Assert returned results, persisted state, effect counts and `session.metrics().roundTripsUsed`. Inspect generated SQL guards and source locations when the result differs. Explain any unavoidable extra trip and the consistency boundary it introduces.
