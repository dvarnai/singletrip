# Eliminating waterfalls at runtime

Start with ordinary SQL or ORM queries on **one request session**. The runtime can batch calls it has already received. It cannot see a query that JavaScript will start after an `await`. The default one-trip budget makes that dependency visible.

## Choose a runtime pattern

Ask what each operation needs before it can start.

- **All inputs are ready.** Start [independent reads](#1-start-independent-reads-together) with `Promise.all`. Issue a [single write](#what-the-session-batches-automatically) directly. Eligible writes can share a statement only with [explicit write batching](#start-independent-writes-together). [Mixed batches](#read-the-pre-write-snapshot) require a second opt-in.
- **Access depends on a check.** Register a [context guard](./auth-and-middleware.md#automatic-read-guards) before starting work. It automatically gates supported reads and writes. Use [`session.mutate`](#2-guard-writes-with-sessionmutate) for a fixed group of writes or route-specific preconditions.
- **One query needs another row.** Let PostgreSQL follow the relationship with a [join or subquery](#3-dependent-lookups). For repeated lookups, [batch the keys](#4-batch-repeated-lookups-by-key).
- **JavaScript or an external service must decide first.** [Authorize the additional trip](#when-another-trip-is-necessary) for that work alone. Recheck mutable conditions on the write.

For the full [decision table](./semantic-contract.md#the-session-api), see the session contract. All examples here run without decorators, directives or a transform. To keep supported sequential `await` calls in application code, see the separate [advanced guide to experimental `@fused`](./cross-await-fusion.md).

## Why sequential calls take separate trips

```ts
// Three trips on the success path if the budget allows them
const member = await getMember(actorId); // RTT #1
if (!member || member.role !== "admin") {
  throw new ForbiddenError();
}

const deal = await getDeal(dealId); // RTT #2
if (!deal) {
  throw new NotFoundError();
}

const org = await getOrg(deal.orgId); // RTT #3
if (org.credits < 1) {
  throw new QuotaExceededError();
}
```

The session can batch only queries that have already started. Here `getDeal` starts after `getMember` finishes, and `getOrg` needs `deal.orgId` from the second read. With the default `maxRoundTrips: 1`, a successful member check leaves no budget for `getDeal`. The session raises `RoundTripBudgetExceededError` before sending that second query.

Pass the same session through every repository. A repository that only queries the database can accept [`QuerySession<TSession>`](./semantic-contract.md#the-session-api). After the calls settle, [`session.inspectPlan()`](./debugging-and-sourcemaps.md#inspect-a-request) shows which operations shared a trip. A second attempt with `budget_exceeded` and `trip: null` means the session refused it before dispatch. Check `diagnostic.hint` before changing the budget.

## What the session batches automatically

The runtime batches eligible **reads** by default. A single read and a batch of concurrent reads both include pending context guards. If a check fails, the session rejects every direct read in the statement with `GuardRejectedError`. Each direct **write** normally takes its own trip, even inside `Promise.all`. For independent writes that can run in either order and commit together, opt in on the request session.

A single conditional write can already do the job. For example, if you only need to spend one credit and learn the new balance, issue the update directly. Any pending context guards run in the same trip.

```ts
const { rows } = await session.db.query<{ credits: number }>(
  "UPDATE organizations SET credits = credits - 1 WHERE id = $1 AND credits > 0 RETURNING credits",
  [orgId],
);
const remainingCredits = rows[0]?.credits ?? null;
```

Here `null` means no row matched, either because the organization was missing or because it had no credits. If a context guard fails, the query rejects with `GuardRejectedError` instead of returning an empty result. Use `session.mutate({ guards, steps })` to name route-specific checks and inspect the failed guard in the outcome.

### Start independent writes together

Here two repositories could each insert an event. Both events are ready up front. Neither insert needs to see the other or decide whether the other runs.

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
  const sql = "INSERT INTO events (id, label) VALUES ($1, $2)";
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

## Five ways to use one round trip

### 1. Start independent reads together

When both reads are safe to run regardless of the other's result, start them before awaiting either one. Eligible reads queued on the same session in the same batching window share one database call. Run JavaScript checks on the returned rows.

```ts
const [member, deal] = await Promise.all([getMember(actorId), getDeal(dealId)]);

if (!member || member.role !== "admin") {
  throw new ForbiddenError();
}
if (!deal) {
  throw new NotFoundError();
}
```

This fetches the deal even when the member check fails. If membership should control the read, register a context guard and issue the tenant-scoped read directly.

```ts
session.addContextGuard("auth:admin", adminLookup(actorId, orgId));
const deal = await dealRepo.findInOrg(orgId, dealId);
```

Here `adminLookup` builds a read-only query that returns a row only for an administrator of this organization. PostgreSQL checks it and gates the deal query in one statement. Use `session.readWithGuards({ admin: adminLookup(actorId, orgId) }, load)` for a check specific to one callback or an explicit outcome. Its reads may run concurrently with that check. Check `outcome.ok` before using any data.

### 2. Guard writes with `session.mutate`

Choose an explicit plan when all these steps must run together or the route needs to distinguish named failures. Use `session.step` to describe each write and `session.mutate` to execute the entire plan once. In this Drizzle example, the guards check the caller's role and the organization's balance. The `UPDATE` also requires a positive balance because another request could spend the last credit concurrently. Check `RETURNING` to confirm that the debit actually happened.

```ts
// The guards and the debit share one statement.
const results = session.unwrap(
  await session.mutate({
    guards: {
      "auth:is_admin": session.db
        .select({ id: members.id })
        .from(members)
        .where(
          and(
            eq(members.id, actorId),
            eq(members.orgId, orgId),
            eq(members.role, "admin"),
          ),
        ),
      "domain:has_credits": session.db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, orgId), gt(organizations.credits, 0))),
    },
    steps: {
      debit: session.step
        .update(organizations)
        .set({ credits: sql`${organizations.credits} - 1` })
        .where(and(eq(organizations.id, orgId), gt(organizations.credits, 0)))
        .returning({ credits: organizations.credits }),
    },
  }),
);
if (results.debit.length === 0) {
  throw new QuotaExceededError();
}
```

Guards accept Drizzle builders, Kysely builders and `pgSql` queries. They run in declaration order. If a guard fails, `session.unwrap` raises a `GuardRejectedError` identifying the failed check. See [Guarded mutations](./mutations-and-guarded-ctes.md) for failure handling and concurrency rules.

### 3. Dependent lookups

For `getDeal(dealId)` followed by `getOrg(deal.orgId)`, let PostgreSQL follow the foreign key. A `LEFT JOIN` lets the caller distinguish a missing deal from a deal with no matching organization.

```sql
SELECT d.id AS deal_id, o.id AS org_id, o.credits
FROM deals AS d
LEFT JOIN organizations AS o ON o.id = d.org_id
WHERE d.id = $1
```

Use the equivalent Drizzle relational query or Kysely `leftJoin` if you prefer. To keep the two result sets separate, filter the organization query with `WHERE id = (SELECT org_id FROM deals WHERE id = $1)`. Now both queries take `dealId` and can start together in `Promise.all`.

To combine the three reads from the opening example, register the member check as a context guard and issue the tenant-scoped join directly. Check authorization before handling missing rows or checking credits.

### 4. Batch repeated lookups by key

Awaiting `dealRepo.findById(id)` inside a loop starts each lookup after the previous one finishes. Give a request-scoped `CoalescingRepository` or `DrizzleTableRepository` all the keys together.

- `await dealRepo.findByIds(ids)` returns the rows it finds.
- `await Promise.all(ids.map((id) => dealRepo.findById(id)))` keeps a position for each input, with `null` for missing rows.

The repository groups duplicate keys before calling its loader. Use a set predicate such as `WHERE id = ANY($1)` or `IN (...)` in the loader to fetch the keys in one query. For related data, `pgRelatedRows` fetches a bounded number of children per parent and `pgAncestors` follows a bounded parent chain. Both return configurations for `session.db.query`.

### 5. Generate related IDs before inserting

Generate parent and child IDs in memory with [`generateUuidV7()`](./client-side-ids.md). Both inserts can then use the same parent ID in one `session.mutate({ steps })` call. For many rows in one table, consider [`pgBulkInsert`](./mutations-and-guarded-ctes.md#bulk-inserts-and-stored-procedures) when one insert has the intended trigger and error behavior.

## When another trip is necessary

A JavaScript password check needs the stored hash before it can authorize a session insert. An external service may also need to return a decision before a write. In either case, keep the default budget and choose **one** way to authorize the follow-up trip.

- For [eager authorization before external I/O](./auth-and-middleware.md), pass `followUpBudget: { additionalTrips: 1, reason: "post-stripe-capture" }` to `session.verifyContextGuards(...)`. Check the outcome before performing the external action.
- For a specific callback, use `await session.withAdditionalBudget(1, "password-hash-verified", () => insertSession())` after the check succeeds.

An extra allowance permits separate dispatches. It does not combine them. For a service that needs two extra trips, scope the allowance to that call with `await session.withAdditionalBudget(2, "approval-flow", () => approveOrder())`. Use `session.metrics().history` to verify the actual trips and their reasons.

### Allowance lifetime

`withAdditionalBudget` authorizes work in the callback's async context. Await every operation that needs the extra credit. Unused credit expires when the callback resolves or rejects. A read still waiting for dispatch loses access to an expired allowance. Spent trips stay in history. `metrics().maxRoundTrips` includes the trips already used and the capacity currently available to the caller.

The coordinator records each read's scope when the query is queued. Checking out or releasing a pooled client can extend the eight-microtask batching window. Neither event gives that client's queries the allowance of the caller that started the window.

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
