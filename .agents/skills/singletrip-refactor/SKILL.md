---
name: singletrip-refactor
description: >-
  Restructure existing PostgreSQL handlers, services and repositories for one
  database round trip (1 RTT) with SingleTrip. Use when removing waterfalls,
  N+1 queries or read-before-write sequences from working code while preserving
  authorization, response semantics, concurrency and side effects.
---

# Refactor an existing request for one round trip

Aim for the fewest database dispatches that preserve the existing behavior on **each path**. Keep the one-trip default. A request that can finish without touching PostgreSQL should still cost zero trips.

## Trace the request before changing it

Follow the entry point through middleware, services, repositories and callbacks to the actual query calls. Include raw pool calls, client leases, ORM hooks and lazy builders. Check where each query **starts**, which session owns it and what waits for its result. A session's metrics cannot see calls made directly through another pool.

For each wait, identify what the next operation needs.

- **An input already known** can often be passed down from the handler.
- **A value from a row** can often stay in SQL.
- **Permission or a business condition** must still control the operation it protects.
- **A decision outside SQL or a fresh snapshot** may require a separate trip.

Establish the baseline with the project's tests or a focused fixture. Record actual driver calls by path when possible. A refused second dispatch is one call **and a failed request**. Label inferred counts as estimates. Preserve existing status codes, error precedence, tenant filters, result ordering, atomicity and exactly when external actions occur.

## Move the scheduling decision to the common caller

Keep the existing ORM, service boundaries and public API where practical. In a Node server, share the pool across requests. For raw `pg`, use `createPgSession({ client: adaptNodePgPool(pool) })`. Create one session per request or reuse the one supplied by middleware. Pass that session to every participating repository. Keep the service responsible for starting related work. A repository can accept `QuerySession<PgSingleTripSession>` or the corresponding Drizzle view when it only needs `db` and `coalesce`.

Choose the smallest rewrite that removes the wait.

| Existing code                                           | Restructure it                                                                                                                                                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sequential independent reads                            | Start both queries on the same session before awaiting either. Move unrelated asynchronous prerequisites ahead of the group. Check for hidden waits inside either repository.                                                         |
| A loop queries one ID at a time                         | Collect known IDs and issue one set query or coalesce lookups. Preserve duplicate positions, order, missing rows and empty-input behavior. Keep loader buckets separate across tenants and filters.                                   |
| One read discovers keys for another                     | Use a join, subquery or bounded set query. Preserve missing parents, pagination and one-to-many cardinality. A join can multiply rows.                                                                                                |
| Middleware reads solely to check access                 | Register `session.addContextGuard` before protected queries. A passing guard must return a row. Apply tenant filters to the data too. Keep distinct denial and missing-row responses.                                                 |
| Check, write, then reload                               | Put mutable conditions on the target write and use `RETURNING`. Check whether a row changed. If callers need distinct failure reasons, preserve them with named checks or keep the separate decision.                                 |
| Separate repositories each execute part of one mutation | Have them return `session.step` descriptors. Collect them in one `session.mutate` with the required guards. Supply the guard predicate in every raw step. Generate UUIDv7 IDs up front for related inserts when the schema allows it. |
| The second write requires the first to change a row     | Feed the first write's `RETURNING` rows into the dependent operation in SQL. A zero-row step does not cancel sibling steps. Check that authorization can still be enforced on the chosen SQL shape.                                   |

For example, `await requireAdmin(); await readBalance(); await debit(); await reload();` may reduce to one guarded `UPDATE … WHERE credits > 0 RETURNING credits`. Check what `readBalance` was used for. If it distinguished missing accounts from exhausted credit, a single empty result loses that distinction. If an event should be recorded only on a successful debit, an independent sibling insert is unsafe.

## Keep the hard boundaries

- Registration costs zero trips and proves nothing until the guard runs. Preserve authorization on an empty set of keys if the route checks access even then. A plain `Promise.all` cannot gate a query. An explicit `readWithGuards` loader may run even on denial. Before a privileged external effect that comes first, await `verifyContextGuards` and check the outcome.
- Check the SQL the driver actually receives. For example, `id = ANY($1::uuid[])` works in an automatic guarded read. The same predicate on an automatic guarded update is unsupported. Use a guarded `session.step.raw` with the supplied predicate in the write or keep the original safe path.
- Keep existing commit and rollback behavior. Only opt into `batchIndependentWrites` when eligible writes can run in either order and commit together. Mixed batches also need `allowPreWriteSnapshotReads`. Sibling reads see the original snapshot and cannot gate a write or fetch its result. Never opt in session-wide without checking the other callers.
- A necessary external decision between a read and a write usually means two database trips. Start and await the follow-up inside `session.withAdditionalBudget(1, reason, action)`. Recheck mutable permissions and the reviewed version on the write. A later failure cannot undo an earlier commit or external effect. Preserve the existing retry and idempotency rules.
- If the required atomicity depends on an interactive transaction that cannot be expressed as one safe statement, preserve that boundary outside SingleTrip. Do not remove guards, split the transaction, open extra sessions or increase the global budget to make the count look better.
- Consider experimental `@fused` only for supported dependencies when retaining sequential code justifies the build and replay requirements. Never mark a call replayable just to pass compilation.

## Verify the change

Exercise the relevant paths against disposable PostgreSQL with the original and revised implementations or equivalent fixtures. Compare returned values, errors, persisted state and effect counts. Include denial, missing data and empty input where applicable. For conditional writes, test a stale or competing update and verify that no dependent event was written on a miss.

To test that denial prevents a protected read from executing, use a test-only view such as `SELECT 1 / divisor AS n FROM probe` with a stored zero divisor. Confirm the read fails on its own. Under a denied context guard, expect `GuardRejectedError` instead of division by zero. A constant `1 / 0` can fail during planning and gives a misleading test.

Count calls at the application's actual driver boundary, excluding fixture setup and independent verification queries. Compare with `session.metrics().roundTripsUsed` and `session.inspectPlan()` after settlement. Add regression assertions for both the behavior and the trip budget. Check payload size and repeated work when replacing a loop with a join. Only claim a latency improvement if measured.

Report the paths changed, before and after counts, the tests run and any remaining dependency that requires another trip. State what could not be verified. For a review-only request, stop at the proposed changes and verification plan.

For SQL eligibility and examples, consult `docs/eliminating-waterfalls.md`, `docs/auth-and-middleware.md` and `docs/mutations-and-guarded-ctes.md` in the SingleTrip checkout or under `node_modules/singletrip/docs/` in a consuming application.
