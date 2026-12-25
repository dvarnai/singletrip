# What a SingleTrip session guarantees

Start with **one session per request**. Give each service and repository the same session. Only calls routed through that session share its pending checks, scheduling and budget. A separate pool or driver call bypasses them.

## The session API

| What you want                            | What you do                                                                                                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Independent reads                        | Start ordinary queries together on the same session with [`Promise.all`](./eliminating-waterfalls.md#start-independent-reads-together).                                         |
| Authentication                           | Register a [context guard](./auth-and-middleware.md) with `session.addContextGuard(...)` before starting work.                                                                  |
| A single write                           | Issue a supported [ORM or SQL write](./auth-and-middleware.md#write-only-endpoints) directly through the session.                                                               |
| Atomic writes with preconditions         | Use [`session.mutate({ guards, steps })`](./eliminating-waterfalls.md#guard-writes-with-sessionmutate) for a fixed set of checks and writes.                                    |
| Automatic batching of independent writes | Opt in with [`batchIndependentWrites: true`](./mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes) and start eligible writes together.                      |
| Mixed reads and writes                   | Enable `batchIndependentWrites` and [`allowPreWriteSnapshotReads`](./eliminating-waterfalls.md#read-the-pre-write-snapshot) only for independent reads of the old state.        |
| A query needs a previous result          | Use a [join or subquery](./eliminating-waterfalls.md#dependent-lookups). To keep supported sequential `await` calls, consider experimental [`@fused`](./cross-await-fusion.md). |
| An unavoidable additional trip           | Authorize just that work with [`session.withAdditionalBudget(1, reason, action)`](./eliminating-waterfalls.md#when-another-trip-is-necessary).                                  |
| Understand what happened                 | Call [`session.inspectPlan()`](./debugging-and-sourcemaps.md#inspect-a-request) after the calls settle.                                                                         |

### What the runtime handles

- **You decide which operations are independent.** Start eligible reads together. The runtime groups calls that reach it in time. Use `session.coalesce` for an explicit lookup loader. A second query that starts after the first result arrives needs another dispatch. See [how to organize a request](./eliminating-waterfalls.md#organize-a-request).
- **You decide what authorizes a write.** The runtime applies pending context guards to supported statements. Put other preconditions on the write itself or in `session.mutate` with named `session.step` writes. Only enable automatic write batching for operations that can commit together in any order.
- **You choose how to handle denial.** Direct calls reject on denial. Use `readWithGuards` or `mutate` for explicit outcomes and `unwrap` to turn a denied outcome into an exception. Verify context guards eagerly and check the outcome before privileged external work.
- **The runtime enforces the budget and reports decisions.** Inspect `session.metrics()` for counts and `session.inspectPlan()` for the reasons behind a batch or refusal. Keep `registerSchema` and connector hooks at the integration boundary. Correctness must hold with all optimizer passes disabled.

### A repository only needs the queries it uses

`QuerySession` exposes `db` and `coalesce` in TypeScript. Passing that session preserves its request guards, batching and budget.

```ts
import type { QuerySession } from "singletrip";
import type { PgSingleTripSession } from "singletrip/pg";

export function findInvoice(session: QuerySession<PgSingleTripSession>, id: string) {
  return session.db.query("SELECT id, total FROM invoices WHERE id = $1", [id]);
}
```

You can also use `QuerySession<DrizzlePgSession<typeof schema>>`. This narrows autocomplete and dependencies. It grants the full database handle, including writes, and supplies no runtime access control. Use a [recognized concrete receiver](./cross-await-fusion.md) in code the compiler must analyze.

## Stable behavior

1. **One trip by default.** Each session starts with `maxRoundTrips: 1`. A trip is a charged connector dispatch. A refusal before the charge costs zero. An error after it, including a driver or decoder error, does not restore the allowance. SingleTrip never silently grants an extra trip, splits a refused atomic batch or retries writes. Interactive transactions are forbidden.
2. **Scope and timing.** A database result awaited before starting a dependent query creates a new dispatch at runtime. Start independent calls on one session before awaiting either. The session groups eligible overlapping work with a common allowance. An explicit `withAdditionalBudget` applies to work started and awaited in its callback and expires when that callback ends. [Eager verification](./auth-and-middleware.md) has a separate follow-up option.
3. **Pending checks.** Register context guards before starting queries. Supported direct reads and writes include the checks in the same statement. Denial blocks the protected operations and raises `GuardRejectedError`. Unsupported guarded shapes fail closed. Guard registration alone proves nothing about the caller and performs no I/O. Use trusted, read-only guard expressions and keep names and parameters stable. Scope each query to the correct rows separately. Automatic runtime checks stay pending for later trips. Successful eager verification clears the checked registrations unless `retainGuardsForFollowUp` is set.
4. **Explicit outcomes.** A `readWithGuards` loader can run alongside the checks, even on denial. Keep it read-only and use data only after `ok`. A guarded `mutate` gates the writes and returns named results or failed guards. A check in JavaScript after SQL completes cannot prevent an earlier write.
5. **Write visibility.** Direct writes normally dispatch separately. `batchIndependentWrites` explicitly allows eligible concurrent writes to share one atomic statement, in any order. `allowPreWriteSnapshotReads` is a second opt-in and requires the first. Sibling reads see the original snapshot, even for an empty result. They never decide whether writes run. Use `RETURNING` to observe changed rows. [Write rules](./mutations-and-guarded-ctes.md) also apply to explicit plans. Check conflict, trigger and constraint behavior before opting in.
6. **Results.** Supported optimizations must preserve per-caller rows, selected columns, aliases, row mode and PostgreSQL text parsers. SQL without an ordering guarantee can return rows in different orders. Callers need deterministic, read-only queries for sharing. A custom parser can fail after a write has committed. Verify the outcome before considering another attempt.
7. **Replay.** Compiled methods must satisfy the [replay and dependency checks](./cross-await-fusion.md). Unverified potentially effectful calls fail compilation. Only mark helpers replayable after verifying their behavior. Workflows with multiple database stages need an explicit [stage limit](./cross-await-fusion.md#when-another-stage-is-necessary). Compilation cannot make a database snapshot see sibling writes.

## Allowance lifetime

`withAdditionalBudget` authorizes work in the callback's async context. Await every operation that needs the extra credit. Unused credit expires when the callback resolves or rejects. A read still waiting for dispatch loses access to an expired allowance. Spent trips stay in history. `metrics().maxRoundTrips` includes the trips already used and the capacity currently available to the caller.

The coordinator records each read's scope when the query is queued. Pool checkout and release can affect when the batch runs. The caller that started the batch cannot lend an allowance to an unrelated query.

- An ordinary trip can cover concurrent reads from several callbacks and callers outside those callbacks. Successful eager verification can also reserve a shared trip with `verifyContextGuards({ followUpBudget: ... })`. See [Auth and middleware](./auth-and-middleware.md).
- Once shared credit runs out, the coordinator groups readers by which live grants they share. A batch uses the innermost grant with credit available to every reader in that batch. A parent and its nested callback can share a parent grant.
- Independent grants pay for separate trips, even when their reasons or SQL are identical. A caller without credit receives `RoundTripBudgetExceededError` without blocking the other readers. Key-based loaders coalesce lookups within each scope and keep that scope across awaits.

For example, after a request spends its default trip, the following calls queue the same SQL. Only the read inside the callback can use the additional trip. Reversing the calls gives the same outcome for each reader.

```ts
const read = () => session.db.query("SELECT name FROM projects WHERE id = $1", [id]);
const [approved, unrelated] = await Promise.allSettled([
  session.withAdditionalBudget(1, "project refresh", read),
  read(),
]);
// approved.status === "fulfilled" and unrelated.status === "rejected"
```

## What can change

| Observation                                                    | What to rely on                                                                                                                                                                                      |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Several operations shared a window today                       | Keep the dependency graph explicit. Microtask counts, pool checkout timing and flush order are implementation details. Test the actual driver count.                                                 |
| A repeated query was removed or a tenant filter was propagated | Matching and schema-based rewrites are optional. Code must be correct with every optimizer pass off. Supply current, enforced schema facts. A propagated filter is never an authorization mechanism. |
| A guard suppressed a SQL operation                             | A planned step can be skipped. The database can still parse and plan expressions. Keep side effects outside guard queries and read callbacks.                                                        |
| A statement contains a particular CTE, encoding or index scan  | Generated names, envelope layout, physical scans and chosen indexes can vary. PostgreSQL decides its execution plan.                                                                                 |
| A trace contains a particular explanation                      | Use typed errors and explicit outcomes in business logic. [Inspect the request](./debugging-and-sourcemaps.md#inspect-a-request) for a bounded, descriptive history.                                 |

For a practical starting point, follow [Eliminating waterfalls at runtime](./eliminating-waterfalls.md). See the [optimizer guide](./batch-query-optimizer.md) for differential checks and the [complexity audit](./complexity-audit.md) for implementation trade-offs.
