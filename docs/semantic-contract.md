# What a SingleTrip session guarantees

The unit of work is a request session. Keep all calls for that request on the same coordinator. A raw driver, a pool used directly or a second session has its own lifecycle and cannot inherit these checks or this budget.

## The session API

| Use                       | Surface                                                                                                                                                                                         |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary application code | `session.db` for driver or ORM calls. Start independent reads together. Use `session.coalesce` for an explicit lookup loader.                                                                   |
| Request boundary          | `addContextGuard` registers a lazy check. Use `verifyContextGuards` and check the outcome before privileged non-database work. Read `inspectPlan()` for decisions and `metrics()` for counters. |
| Explicit plans            | `readWithGuards` for a checked read outcome, `mutate` and `step` for named atomic writes. `unwrap` converts a denied outcome to an exception.                                                   |
| Advanced integrations     | `withAdditionalBudget` for a necessary extra trip, `registerSchema` for trusted optimizer metadata, connector hooks and coordinator APIs for adapters.                                          |
| Experimental compilation  | `@fused` and `"use singletrip"` opt into build-time transformation, capture and replay. Ordinary runtime batching needs neither.                                                                |

A runtime repository can declare only the part it uses. `QuerySession` is a TypeScript view over the original session. Passing that session preserves its request guards, batching and budget.

```ts
import type { QuerySession } from "singletrip";
import type { PgSingleTripSession } from "singletrip/pg";

export function findInvoice(session: QuerySession<PgSingleTripSession>, id: string) {
  return session.db.query("SELECT id, total FROM invoices WHERE id = $1", [id]);
}
```

You can also use `QuerySession<DrizzlePgSession<typeof schema>>`. This narrows autocomplete and dependencies. It grants the full database handle, including writes, and supplies no runtime access control. Use a [recognized concrete receiver](./cross-await-fusion.md) in code the compiler must analyze.

## Stable behavior

1. **One trip by default.** Each session starts with `maxRoundTrips: 1`. A trip is a charged connector dispatch. A refusal before the charge costs zero. An error after it, including a driver or decoder error, does not restore the allowance. SingleTrip never silently grants an extra trip, splits a refused atomic batch or retries writes. Interactive transactions remain forbidden.
2. **Scope and timing.** A database result awaited before starting a dependent query creates a new dispatch at runtime. Start independent calls on one session before awaiting either. The session groups eligible overlapping work with a common allowance. An explicit `withAdditionalBudget` applies to work started and awaited in its callback and expires when that callback ends. [Eager verification](./auth-and-middleware.md) has a separate follow-up option.
3. **Pending checks.** Register context guards before starting queries. Supported direct reads and writes include the checks in the same statement. Denial blocks the protected operations and raises `GuardRejectedError`. Unsupported guarded shapes fail closed. Guard registration alone proves nothing about the caller and performs no I/O. Use trusted, read-only guard expressions and keep names and parameters stable. A guard checks a condition. Scope each query to the correct rows separately.
4. **Explicit outcomes.** A `readWithGuards` loader can run alongside the checks, even on denial. Keep it read-only and use data only after `ok`. A guarded `mutate` gates the writes and returns named results or failed guards. A check in JavaScript after SQL completes cannot prevent an earlier write.
5. **Write visibility.** Direct writes normally dispatch separately. `batchIndependentWrites` explicitly allows eligible concurrent writes to share one atomic statement, in any order. `allowPreWriteSnapshotReads` is a second opt-in and requires the first. Sibling reads see the original snapshot, even for an empty result. They never decide whether writes run. Use `RETURNING` to observe changed rows. [Write rules](./mutations-and-guarded-ctes.md) also apply to explicit plans. Check conflict, trigger and constraint behavior before opting in.
6. **Results.** Supported optimizations must preserve per-caller rows, selected columns, aliases, row mode and PostgreSQL text parsers. SQL without an ordering guarantee can return rows in different orders. Callers need deterministic, read-only queries for sharing. A custom parser can fail after a write has committed. Verify the outcome before considering another attempt.
7. **Replay.** Compiled methods must satisfy the [replay and dependency checks](./cross-await-fusion.md). Unverified potentially effectful calls fail compilation. Only mark helpers replayable after verifying their behavior. A later stage still needs an explicit allowance. Compilation cannot make a database snapshot see sibling writes.

## What can change

| Observation                                                    | What to rely on                                                                                                                                                                                      |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Several operations shared a window today                       | Keep the dependency graph explicit. Microtask counts, pool checkout timing and flush order are implementation details. Test the actual driver count.                                                 |
| A repeated query was removed or a tenant filter was propagated | Matching and schema-based rewrites are optional. Code must be correct with every optimizer pass off. Supply current, enforced schema facts. A propagated filter is never an authorization mechanism. |
| A guard suppressed a SQL operation                             | A planned step can be skipped. The database can still parse and plan expressions. Keep side effects outside guard queries and read callbacks.                                                        |
| A statement contains a particular CTE, encoding or index scan  | Generated names, envelope layout, physical scans and chosen indexes can vary. PostgreSQL decides its execution plan.                                                                                 |
| A trace contains a particular explanation                      | Use typed errors and explicit outcomes in business logic. [Inspect the request](./debugging-and-sourcemaps.md#inspect-a-request) for a bounded, descriptive history.                                 |

For a practical starting point, follow [Eliminating waterfalls at runtime](./eliminating-waterfalls.md). See the [optimizer guide](./batch-query-optimizer.md) for differential checks and the [complexity audit](./complexity-audit.md) for implementation trade-offs.
