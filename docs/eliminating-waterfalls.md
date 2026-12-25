# Eliminating waterfalls at runtime

A waterfall happens when the application waits for one database response before sending the next query. Two methods in separate repositories can share a trip. Two queries inside one method can still require two trips.

For each operation, ask **what inputs do I already have** and **what must be true before this can run**? Start independent [reads](#start-independent-reads-together) together. Put checks that control [writes](#write-in-one-trip) in SQL. Spend [another trip](#when-another-trip-is-necessary) when the application must act on the first result.

This guide uses ordinary SingleTrip sessions. Start with the [PostgreSQL quickstart](../README.md#getting-started) for setup or the [session contract](./semantic-contract.md#the-session-api) for a quick decision table.

## Organize a request

Keep the decision about **when** to run queries in the code that knows the whole use case. You can keep the SQL in separate repositories.

| Where                         | Responsibility                                                                                                               | Trips                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Application startup           | In a Node server, create a shared pool. Load optional schema metadata here.                                                  | Outside the request            |
| Request handler or middleware | Validate inputs, create one session and register any [context guards](./auth-and-middleware.md). Pass the same session down. | 0                              |
| Service                       | Start independent reads together or submit the complete write operation.                                                     | 1 for an eligible group        |
| Repository                    | Use the supplied session. Return a query promise, a guard query or a named write step as appropriate.                        | Included in the service's trip |
| Response                      | Check guard outcomes and affected rows, format data and inspect the plan.                                                    | 0                              |

A small route can handle all these responsibilities. Keep a session local to one request. A repository that opens another session gets its own budget and loses the caller's pending checks. A repository that uses the pool directly bypasses both.

## Start independent reads together

Suppose a deal page needs a membership check, a deal with its organization name and the five latest events. The request already contains the actor, organization and deal IDs. Here is one way the waits can accumulate.

```ts
// Four database calls on the successful path if the budget allows them.
await requireMember(session, actorId, orgId);
const deal = await findDeal(session, orgId, dealId);
if (!deal) return null;
const organization = await findOrganization(session, deal.orgId);
const events = await recentEvents(session, orgId, dealId);
```

With the default `maxRoundTrips: 1`, the membership query spends the budget. The session raises `RoundTripBudgetExceededError` before sending the deal query. Increasing the budget would leave four network waits.

Three changes bring this to one trip.

1. Register the membership check as a guard. PostgreSQL can enforce it in the same statement as the reads.
2. Fetch the organization name with the deal using a join.
3. Start the deal and event queries together. Both have their keys and both are safe for a member to run even if the deal turns out to be missing.

```ts
import type { QuerySession } from "singletrip";
import { pgSql, type PgSingleTripSession } from "singletrip/pg";

// deals.ts
function dealSummary(
  session: QuerySession<PgSingleTripSession>,
  orgId: string,
  dealId: string,
) {
  return session.db.query<{ title: string; organization: string }>(
    `SELECT d.title, o.name AS organization
       FROM deals d JOIN organizations o ON o.id = d.org_id
      WHERE d.org_id = $1 AND d.id = $2`,
    [orgId, dealId],
  );
}

// events.ts
function recentEvents(
  session: QuerySession<PgSingleTripSession>,
  orgId: string,
  dealId: string,
) {
  return session.db.query<{ label: string }>(
    `SELECT label FROM events
      WHERE org_id = $1 AND deal_id = $2
      ORDER BY created_at DESC, id DESC LIMIT 5`,
    [orgId, dealId],
  );
}

// deal-page.ts
export async function loadDealPage(
  session: PgSingleTripSession,
  actorId: string,
  orgId: string,
  dealId: string,
) {
  session.addContextGuard(
    "auth:member",
    pgSql`SELECT 1 FROM members WHERE id = ${actorId} AND org_id = ${orgId}`,
  );
  const [deal, events] = await Promise.all([
    dealSummary(session, orgId, dealId),
    recentEvents(session, orgId, dealId),
  ]);
  const row = deal.rows[0];
  return row ? { ...row, events: events.rows } : null;
}
```

Both queries filter by organization. The guard checks membership and gates both reads. It cannot supply a missing tenant filter. Denial rejects with `GuardRejectedError`. An authorized request for a missing deal returns `null`. A deal with no events has an empty list. All three paths use **one trip**.

The repository functions take a [narrow view of the session](./semantic-contract.md#a-repository-only-needs-the-queries-it-uses). They submit SQL as soon as they're called. With Kysely, call `.execute()` on each read. With Drizzle, pass the query builders to `Promise.all` together. See [using Kysely and raw SQL together](./api.md#kysely-and-raw-sql).

**Watch for hidden waits.** `Promise.all` only groups promises in JavaScript. If one repository waits on a remote flag or an earlier SQL result before submitting its query, the other query may have already left. Resolve independent prerequisites before starting the database work. Never start a query speculatively if an earlier result must authorize it.

## Dependent lookups

A genuine dependency means the second operation needs a value the caller cannot supply yet. Give PostgreSQL the key you do have.

| What you need                                  | One-trip shape                                                                                                                                                                                                                      |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Related fields on one row                      | Join the tables as in `dealSummary`. Use a `LEFT JOIN` to keep a parent that has no matching child.                                                                                                                                 |
| Separate lists under a known parent            | Schedule both reads together. This avoids repeating parent columns for every child.                                                                                                                                                 |
| Separate results when only a child ID is known | Use the same ID in both reads. For example, the organization query can use `WHERE id = (SELECT org_id FROM deals WHERE id = $1)`. Preserve the tenant filters in both queries.                                                      |
| A count, existence check or total              | Use `count`, `EXISTS` or `sum` in SQL instead of fetching every row for a JavaScript loop. For a guard, use `SELECT 1 WHERE EXISTS (...)` so failure returns no row.                                                                |
| Children for many parents or a parent chain    | Use a bounded set query. [`pgRelatedRows` and `pgAncestors`](./api.md#postgresql) build queries for `session.db.query`. Check the [guarded SQL restrictions](./auth-and-middleware.md#automatic-read-guards) before using a helper. |

## Batch repeated lookups by key

A loop that awaits one call per ID can cost a trip per iteration. If one caller owns all the IDs, use one set query. Return early for empty input. This example preserves the caller's order, duplicate positions and missing entries. It assumes canonical UUID strings, such as the ones returned by `generateUuidV7()`.

```ts
import type { QuerySession } from "singletrip";
import type { PgSingleTripSession } from "singletrip/pg";

export async function dealTitles(
  session: QuerySession<PgSingleTripSession>,
  orgId: string,
  ids: readonly string[],
) {
  if (ids.length === 0) return [];
  const { rows } = await session.db.query<{ id: string; title: string }>(
    "SELECT id, title FROM deals WHERE org_id = $1 AND id = ANY($2::uuid[])",
    [orgId, ids],
  );
  const titles = new Map(rows.map((row) => [row.id, row.title]));
  return ids.map((id) => titles.get(id) ?? null);
}
```

If several callers discover keys independently, use `session.coalesce` or a request-scoped `CoalescingRepository` with a set query in `loadByIds`. Start the lookups together. Use a different bucket for each tenant, filter and result shape because one loader serves all callers in a bucket. Coalescing groups pending calls. It does not cache results for later awaits.

- `await repo.findByIds(ids)` preserves input order among the rows it finds and omits missing rows.
- `await Promise.all(ids.map((id) => repo.findById(id)))` keeps a position for each input with `null` for missing rows.

## Write in one trip

### Put the condition and result on the write

A route that closes an open deal can avoid both a preliminary status read and a follow-up fetch. Put the required state in `WHERE` and return the new state with `RETURNING`. This is a separate request from the deal page.

```ts
import { pgSql, type PgSingleTripSession } from "singletrip/pg";

export async function closeDeal(
  session: PgSingleTripSession,
  actorId: string,
  orgId: string,
  dealId: string,
) {
  session.addContextGuard(
    "auth:admin",
    pgSql`SELECT 1 FROM members
          WHERE id = ${actorId} AND org_id = ${orgId} AND role = 'admin'`,
  );
  const { rows } = await session.db.query<{ id: string; status: string }>(
    `UPDATE deals SET status = 'closed'
      WHERE org_id = $1 AND id = $2 AND status = 'open'
      RETURNING id, status`,
    [orgId, dealId],
  );
  return rows[0] ?? null;
}
```

The guard and update share a trip. A failed guard rejects the call. The function returns `null` if the deal is missing or another writer has already closed it. Only a returned row proves this call closed the deal. Check that result before sending a notification.

### Guard writes with `session.mutate`

When a service needs a fixed set of writes or named preconditions, let repositories **build steps** and have the service call `session.mutate` once. Calling `session.db.query` in a step factory would start the write before the plan exists.

```ts
// Each helper constructs a query or a session.step descriptor without sending SQL.
const outcome = await session.mutate({
  guards: { "auth:admin": adminLookup(actorId, orgId) },
  steps: {
    project: insertProjectStep(session, projectId, orgId),
    task: insertTaskStep(session, taskId, projectId),
  },
});
const results = session.unwrap(outcome);
```

Generate `projectId` and `taskId` on the client so both inserts have their inputs up front. See the [complete parent and child example](./client-side-ids.md#insert-a-parent-and-child-in-one-trip) and [guarded mutation plans](./mutations-and-guarded-ctes.md#plan-the-writes-together). Raw steps must apply the supplied guard predicate.

The writes share one statement and one snapshot. They cannot read each other's table changes. A database error rolls back the statement, but an update matching zero rows is a successful SQL operation. **If a second write depends on the first actually changing a row**, [use the first write's `RETURNING` rows](./mutations-and-guarded-ctes.md#when-one-write-depends-on-another) as the input to the second. Putting the writes in adjacent steps does not enforce it.

### Choose between bulk and independent writes

If one caller has many rows for one table, prefer one multi-row insert or [`pgBulkInsert`](./mutations-and-guarded-ctes.md#bulk-inserts-and-stored-procedures). If separate callers already have independent writes and each needs its own result, consider the session option below. Use an explicit plan when the exact group must be fixed in advance.

### Start independent writes together

Suppose two parts of a service need to append unrelated events to a log. Both entries are ready up front. Neither insert needs to see the other or decide whether the other runs.

```ts
import { generateUuidV7 } from "singletrip";
import { createPgSession, type PgDriverClient } from "singletrip/pg";

export async function recordEvents(
  client: PgDriverClient,
  first: string,
  second: string,
) {
  const session = createPgSession({
    client,
    sessionOptions: { batchIndependentWrites: true },
  });
  const sql = "INSERT INTO event_log (id, label) VALUES ($1, $2)";
  const firstId = generateUuidV7();
  const secondId = generateUuidV7();
  const writes = await Promise.all([
    session.db.query(sql, [firstId, first]),
    session.db.query(sql, [secondId, second]),
  ]);
  return {
    counts: writes.map((write) => write.rowCount),
    trips: session.metrics().roundTripsUsed,
  };
}
```

The two inserts share one trip. Each caller gets its own result. A database error rolls back both inserts. Awaiting the first write before starting the second costs two trips and exceeds the default budget. For many rows with the same shape, consider a single `pgBulkInsert`.

The option applies to concurrent direct writes across the whole session, including calls through Drizzle or Kysely. Check the [accepted SQL and independence requirements](./mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes) before enabling it. Pending context guards run once per group and gate all its writes. Unsupported groups fail before dispatch. The write option by itself also rejects a window containing reads.

### Read the pre-write snapshot

Use both flags only when the caller can see the original data and the write should run regardless of the read result. For example, a stock adjustment screen can display the previous quantity and the quantity the update returned.

```ts
import { createPgSession, type PgDriverClient } from "singletrip/pg";

export async function adjustStock(client: PgDriverClient, id: string, units: number) {
  const session = createPgSession({
    client,
    sessionOptions: {
      batchIndependentWrites: true,
      allowPreWriteSnapshotReads: true,
    },
  });
  const [before, changed] = await Promise.all([
    session.db.query<{ units: number }>("SELECT units FROM stock WHERE id = $1", [id]),
    session.db.query<{ units: number }>(
      "UPDATE stock SET units = $1 WHERE id = $2 RETURNING units",
      [units, id],
    ),
  ]);
  return { before: before.rows[0]?.units, after: changed.rows[0]?.units };
}
```

With 7 units in stock and no concurrent changes, setting the quantity to 4 returns `{ before: 7, after: 4 }` in one trip, even if the update starts first. The `SELECT` sees the statement snapshot. `RETURNING` reports the actual update. A concurrent writer may change the row between the snapshot and the update, so use a predicate on the write itself for concurrency checks.

**Never use the snapshot read as authorization.** A missing member row would still allow a sibling write to run. Register a context guard or put the permission check in `session.mutate`. When a pending guard fails, every caller in that same mixed statement rejects. If a read starts in a separate window, it rechecks pending context guards and needs its own trip. See [snapshot read limits](./mutations-and-guarded-ctes.md#pre-write-snapshot-reads).

## When another trip is necessary

Keep a second trip when the next operation really needs a decision outside PostgreSQL or a new snapshot. Minimize trips **on each side of that decision**. For example, load the data needed for an external review together, stop on refusal and make the update conditional on the version that was reviewed.

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function reviewDeal(
  session: PgSingleTripSession,
  orgId: string,
  dealId: string,
  approve: (amount: number) => Promise<boolean>,
) {
  // Middleware has already registered the reviewer's access guard.
  const { rows } = await session.db.query<{ amount_cents: number; version: number }>(
    `SELECT amount_cents, version FROM deals
      WHERE org_id = $1 AND id = $2 AND status = 'pending'`,
    [orgId, dealId],
  );
  const deal = rows[0];
  if (!deal || !(await approve(deal.amount_cents))) return null;

  return session.withAdditionalBudget(1, "record external approval", async () => {
    const changed = await session.db.query<{ id: string }>(
      `UPDATE deals SET status = 'approved', version = version + 1
        WHERE org_id = $1 AND id = $2 AND status = 'pending' AND version = $3
        RETURNING id`,
      [orgId, dealId, deal.version],
    );
    return changed.rows[0] ?? null;
  });
}
```

Assume `amount_cents` and `version` are PostgreSQL integers, every change to the reviewed data increments `version` and `approve` returns a decision without committing a payment. Missing deal or declined review costs **one database trip**. Approval costs **two**, even if the row changed in the meantime and the update returns no rows. The external call has its own latency. Pending automatic guards run again on the second trip.

The callback's allowance expires when it finishes. Start and await the follow-up inside it. Separate dispatches can see different state and cannot roll back each other. See [allowance lifetime](./semantic-contract.md#allowance-lifetime) for concurrent callers. If a privileged external action must come **before** the first data query, [verify context guards eagerly](./auth-and-middleware.md#external-actions) and check the outcome before acting.

## Check the result

After the calls settle, check `session.metrics().roundTripsUsed` and [`session.inspectPlan()`](./debugging-and-sourcemaps.md#inspect-a-request) on the original session. Find the first charged trip and the next attempted operation. A `budget_exceeded` attempt with `trip: null` means the session stopped it before dispatch. Look for an unnecessary wait, another session or a missing SQL dependency before increasing the allowance.

In a test, also count actual driver calls to catch code that bypasses the session. Exercise missing rows, denied access and a concurrent change. Check stored data after writes. A low trip count alone cannot show whether the right rows changed or the request got faster. [Measure latency and payload size](./benchmarking.md) for your workload.

If you want to keep sequential `await` calls in application code, the separate [experimental `@fused` guide](./cross-await-fusion.md) explains which dependencies can be compiled into a statement. All patterns in this guide work at runtime without a build step.
