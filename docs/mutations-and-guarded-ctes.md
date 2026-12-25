# Write data in one PostgreSQL round trip

Start with the value the caller needs back. If a route spends a credit and returns the new balance, a separate balance check, update and reload would take three trips. A conditional update does all three in one. This example assumes the caller has access to the organization. For a live permission check, [register a guard](#automatic-context-guards) before issuing the update.

```ts
const result = await session.db.query<{ credits: number }>(
  "UPDATE organizations SET credits = credits - 1 WHERE id = $1 AND credits > 0 RETURNING credits",
  [orgId],
);
const balance = result.rows[0]?.credits;
```

An empty result means the organization is missing or the balance no longer qualifies. A returned `0` means the update spent the last credit. Keep `credits > 0` on the update so that a concurrent request cannot spend that same credit.

Use the [same request session](./eliminating-waterfalls.md) throughout. The following patterns all work at runtime with the default one-trip budget.

| What the request needs                                 | How to organize the write                                                                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| One update, insert or delete                           | Issue it directly through `session.db`. Register any [context guards](#automatic-context-guards) first.                                |
| A specific group of writes or a named precondition     | Build steps in the repositories and [call `session.mutate` once](#plan-the-writes-together) in the service.                            |
| A parent and its children                              | [Generate IDs up front](./client-side-ids.md#insert-a-parent-and-child-in-one-trip) and pass them to the steps.                        |
| Many rows with the same shape                          | Use [one bulk insert](#bulk-inserts-and-stored-procedures).                                                                            |
| Independent writes from separate callers               | [Opt into batching](#automatic-batching-of-independent-writes) if they can commit together in any order.                               |
| Data alongside a write                                 | Get changed values from `RETURNING`. Only opt into [snapshot reads](#pre-write-snapshot-reads) for independent reads of the old state. |
| A write must actually change a row before another runs | [Read the first write's `RETURNING` rows in SQL](#when-one-write-depends-on-another).                                                  |

## Automatic context guards

Register checks before starting work. A guard passes if it returns **at least one row**. Use `SELECT 1 WHERE …`. A bare `SELECT false` returns a row and passes.

```ts
import { pgSql, type PgSingleTripSession } from "singletrip/pg";

export async function renameOrganization(
  session: PgSingleTripSession,
  userId: string,
  orgId: string,
  name: string,
) {
  session.addContextGuard(
    "auth:admin",
    pgSql`SELECT 1 FROM members
          WHERE id = ${userId} AND org_id = ${orgId} AND role = 'admin'`,
  );
  return session.db.query<{ id: string }>(
    "UPDATE organizations SET name = $1 WHERE id = $2 RETURNING id",
    [name, orgId],
  );
}
```

Registration costs zero trips. The supported write and its checks take one, including on a write-only endpoint. This applies to raw pg, Drizzle and Kysely queries routed through the session. Scope the write to the same tenant as the check.

- **Allowed.** The driver returns the write result. Use `RETURNING` to check which rows changed. A write matching zero rows still succeeds.
- **Denied.** Every caller in the statement receives `GuardRejectedError` naming the first failed guard. No target rows pass the guard. Statement-level triggers can still run. See [guard lifetimes and HTTP errors](./auth-and-middleware.md#write-only-endpoints).
- **Unsupported SQL.** The session refuses the automatic group before dispatch. It never removes the check or retries the write. For a more complex operation, consider an [explicit guarded step](#raw-sql-and-kysely-steps).

Even one protected write must fit the [automatic write rules](#which-writes-can-share-a-trip). Pending guards also rule out utility commands and `SELECT INTO`. Use trusted, read-only, non-locking `SELECT` guards. Joins, `EXISTS` and expressions such as `now()` work. Avoid comments, `WITH`, reserved `_st_` identifiers and side effects.

## Plan the writes together

Use `session.mutate({ guards, steps })` when a route needs named checks or the exact set of writes matters. An explicit plan has one dispatch, regardless of how many repositories contributed steps.

1. Work out the IDs and values in the service. Pass the session to each repository and have it return a `session.step` builder. An ordinary `session.db` write would spend a trip when executed.
2. Collect at least one step. Pass the guard queries as builders without awaiting them. SingleTrip checks pending context guards first, then the named route guards.
3. Await `session.mutate` once. If `outcome.ok` is false, inspect `outcome.failedGuards` or use `session.unwrap(outcome)` to throw `GuardRejectedError`. On success, check each required `RETURNING` result in `outcome.results`.

This Drizzle example gives the debit two named checks. It assumes `members` and `organizations` from your schema, the verified actor ID and the target organization ID. The admin check and balance check cost no separate trips.

```ts
import { and, eq, gt, sql } from "drizzle-orm";

const admin = session.db
  .select({ id: members.id })
  .from(members)
  .where(
    and(eq(members.id, actorId), eq(members.orgId, orgId), eq(members.role, "admin")),
  );
const canSpend = and(eq(organizations.id, orgId), gt(organizations.credits, 0));
const hasCredits = session.db
  .select({ id: organizations.id })
  .from(organizations)
  .where(canSpend);
const debit = session.step
  .update(organizations)
  .set({ credits: sql`${organizations.credits} - 1` })
  .where(canSpend)
  .returning({ credits: organizations.credits });

const outcome = await session.mutate({
  guards: { "auth:is_admin": admin, "domain:has_credits": hasCredits },
  steps: { debit },
});
const balance = session.unwrap(outcome).debit[0]?.credits;
```

**Why test the balance twice?** The guard gives the caller a named reason for denial at the start of the statement. A concurrent debit can still take the last credit. The condition on the update protects the balance at write time. If `balance` is `undefined`, the debit changed no rows.

A successful plan means the guards passed and PostgreSQL completed the statement. A step that affected zero rows does **not** cancel its siblings. A thrown application error after `mutate` returns cannot undo committed writes. For a plan with several required inserts, see [creating a project with its first task](./client-side-ids.md#insert-a-parent-and-child-in-one-trip).

### Drizzle steps

`PgMutationStepFactory` in `singletrip/drizzle` exposes `session.step.insert`, `session.step.update` and `session.step.delete`. The typed builders `PgInsertStepBuilder`, `PgUpdateStepBuilder` and `PgDeleteStepBuilder` support full or partial `.returning()` projections. Insert steps support `onConflictDoNothing` and `onConflictDoUpdate`. Automatic guarded writes reject upserts.

### Raw SQL and Kysely steps

Use `PgRawStepFactory` through `pgSession.step.raw` on a [PostgreSQL session](./api.md#postgresql). For example, with request authorization already registered and an organization ID in scope, build the same conditional debit in SQL.

```ts
import { pgSql } from "singletrip/pg";

const update = pgSql`
  UPDATE organizations SET credits = credits - 1
  WHERE id = ${orgId} AND credits > 0
`;
const outcome = await pgSession.mutate({
  guards: {
    "domain:has_credits": pgSql`
      SELECT 1 FROM organizations WHERE id = ${orgId} AND credits > 0
    `,
  },
  steps: {
    debit: pgSession.step.raw<{ id: string; credits: number }>({
      kind: "update",
      unguarded: pgSql`${update} RETURNING id, credits`,
      guarded: (gate) => pgSql`${update} AND ${pgSql.raw(gate)} RETURNING id, credits`,
    }),
  },
});
const balance = pgSession.unwrap(outcome).debit[0]?.credits;
```

**Apply the supplied predicate in every raw step.** The factory uses `unguarded` only when the plan has no guards. Otherwise it requires a `guarded` builder and trusts it to enforce the gate. Keep the same conditions and projection in both versions. Parenthesize existing `OR` conditions before appending `AND`. For an insert, gate the input rows with `INSERT … SELECT … WHERE …`.

`pgSql` binds ordinary values as parameters. Only pass trusted SQL such as the supplied predicate to `pgSql.raw`. Guards and raw steps accept `pgSql` fragments, `{ sql, params }`, Drizzle builders and Kysely builders. `normalizeQuerySource` calls `.toSQL()` or `.compile()` as needed. Raw steps can supply a `mapRows` decoder.

## Automatic batching of independent writes

By default, each direct write needs a separate trip, even inside `Promise.all`. The first can commit and the budget can reject the next. If every concurrent write on this session can run in either order and commit together, enable `sessionOptions: { batchIndependentWrites: true }` and [start the calls together](./eliminating-waterfalls.md#start-independent-writes-together). Neither batching flag increases the budget.

Two independent event inserts can share one statement. A debit and its receipt cannot safely use this pattern if a zero-row debit must suppress the receipt. Consider the effects of triggers, defaults, partitions, inheritance, views, custom types and operators, row policies and cascading constraints. SingleTrip can inspect the SQL, but only the application knows those dependencies.

### Which writes can share a trip?

The rules below apply to concurrent automatic groups and to individual writes with pending context guards. Check the actual SQL emitted by the ORM. Each caller gets its own results. Keep mutable parameter values such as arrays, dates and buffers unchanged until the calls settle.

| Shape                                                               | Accepted in an automatic group                                                                                                                              |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INSERT INTO t (a, b) VALUES ($1, $2)`                              | One or more value lists with explicit column names. Multiple plain inserts can share a table. Every insert executes, even with identical inputs.            |
| `UPDATE stock SET units = units - $1 WHERE id = $2 AND units >= $1` | Simple assignments, including increments and decrements of the assigned column. Requires a `WHERE` clause.                                                  |
| `DELETE FROM jobs WHERE id = $1`                                    | Requires a `WHERE` clause. Each update or delete needs a distinct target from every other write. Even different bound keys on the same table are rejected.  |
| `RETURNING`                                                         | Optional. Use `*`, `table.*`, or a list of target columns or `1` with optional `AS` aliases. Each caller gets its own rows, command and affected row count. |

Use bound parameters, plain literals or `DEFAULT` in values and assignments. Supported parameter casts are `uuid`, `text`, `int`, `integer`, `int4`, `bigint`, `int8`, `bool`, `boolean` and `numeric`. Predicates can use simple column comparisons to values or `IS [NOT] NULL` joined by `AND`, with up to 16 levels of parentheses. Use simple or double-quoted identifiers up to 63 UTF-8 bytes, optional schema qualification and no table aliases. The `_st_` prefix is reserved.

A group can include up to 100 guards and up to 100 writes and snapshot reads combined. The 65,535 parameter limit includes every guard. Number each query's placeholders from `$1` without gaps. A trailing semicolon is fine. Comments, function calls, subqueries, `WITH`, `INSERT … SELECT`, `ON CONFLICT`, `UPDATE … FROM`, `DELETE … USING`, `MERGE` and `CALL` are outside the group grammar. With batching enabled, a lone write without pending context guards or snapshot reads uses a standalone driver command.

For a guarded multi-row insert, use bare parameters, string literals or `NULL`. A column may use `DEFAULT` if every row uses it. PostgreSQL resolves the omitted defaults. A missing `INSERT` privilege on one of those columns blocks the whole statement and rejects callers with `UnsupportedCapabilityError` after one trip.

### Pre-write snapshot reads

Set **both** `batchIndependentWrites: true` and `allowPreWriteSnapshotReads: true` in `sessionOptions` only if the read may see the **old** data and can never decide whether a write runs. Both flags default to off. Setting the second flag alone is a configuration error.

For example, a [stock adjustment](./eliminating-waterfalls.md#read-the-pre-write-snapshot) can return a snapshot of the original stock and the new quantity from `UPDATE … RETURNING`. Submitting the update first does not make the sibling read see the new quantity. A missing row in the read does not stop the update.

- Select columns, `1` or a single wildcard (`*` or `table.*`) from one table. Column aliases using `AS`, the simple predicates above and an integer or parameterized `LIMIT` are supported. `SELECT 1` can omit the table.
- Keep joins, table aliases, ordering, aggregates, functions, subqueries, comments, `WITH` and locking clauses outside mixed batches. Calls from explicit guarded read loaders cannot join either.
- Pending context guards gate the entire statement. Every write must fit the rules even when the group contains just one write. Mixed batches preserve individual results without deduplication. [Read-only batches](./auth-and-middleware.md#automatic-read-guards) still use the read optimizer.

### Failure and timing

SingleTrip groups calls that reach the same request session before dispatch. `Promise.all` cannot guarantee that two writes reach the session together if either repository awaits other work first. For fixed membership, use [one explicit plan](#plan-the-writes-together).

| Event                                                                                          | Result                                                                                    |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Unsupported automatic group, mixed batch without the second opt-in or no shared trip allowance | The group is rejected before dispatch. The runtime never splits or retries it.            |
| PostgreSQL rejects a statement                                                                 | The entire statement rolls back. Every caller in that batch receives an error.            |
| A predicate matches zero rows                                                                  | That write succeeds with zero changed rows. Other writes still run.                       |
| A caller's custom field parser throws                                                          | That caller can reject after the database commits. Check persisted state before retrying. |

## PostgreSQL CTE snapshot rules

PostgreSQL gives sibling writes in a single `WITH` statement a [shared table snapshot](https://www.postgresql.org/docs/16/queries-with.html#QUERIES-WITH-MODIFYING). Each common table expression (CTE) sees the state before its siblings' changes. PostgreSQL may run the steps in any order, regardless of their position in `steps`. This applies to explicit plans, automatic batches and individual compiled stages. Avoid modifying the same row twice in one statement.

- To receive changed values, request `RETURNING` on the original write.
- To pass changed values to another operation, refer to the first write's returned rows in SQL. `session.mutate` does not pass a previous step's results into the next builder.
- For a fresh base-table snapshot after a write, [authorize another trip](./eliminating-waterfalls.md#when-another-trip-is-necessary) with `session.withAdditionalBudget(1, reason, action)`. Concurrent changes may be visible on that trip. The first statement remains committed if the follow-up fails.

### When one write depends on another

Suppose an audit event must exist only when a debit updates a row. A sibling insert in a mutation plan could run even if the update changes nothing. Make the returned rows from `debited` the only input to the insert.

This example uses a standalone PostgreSQL statement with its authorization check in SQL. It assumes verified actor and organization IDs, a UUID primary key on `credit_events` and **no pending context guards**.

```ts
import { generateUuidV7 } from "singletrip";

const result = await pgSession.db.query<{ id: string }>(
  `WITH debited AS (
     UPDATE organizations
     SET credits = credits - 1
     WHERE id = $1 AND credits > 0
       AND EXISTS (
         SELECT 1 FROM members
         WHERE id = $2 AND org_id = $1 AND role = 'admin'
       )
     RETURNING id
   )
   INSERT INTO credit_events (id, org_id)
   SELECT $3, id FROM debited
   RETURNING id`,
  [orgId, actorId, generateUuidV7()],
);
```

An empty `result.rows` means no event was inserted. An insert error rolls back the debit. Both writes use one trip. If the route already has pending guards, keep them and choose a supported guarded operation. SingleTrip rejects a standalone modifying CTE with pending guards.

### Choosing how to run a `WITH` statement

`classifyPgStatement` checks the command in each CTE and the outer command. Leading comments, string literals and quoted identifiers do not count as commands.

| SQL shape                                                          | Execution                                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Read-only CTEs with an outer `SELECT`                              | Eligible for a read batch without pending guards. Automatic read guards reject `WITH`.           |
| A CTE containing a write, even if the outer query is a `SELECT`    | Run a standalone `db.query`. PostgreSQL requires the modifying CTE at the top level.             |
| Read-only CTEs followed by an outer `INSERT`, `UPDATE` or `DELETE` | Use a standalone `db.query` or an explicit raw step. Put the guard predicate on the outer write. |
| `MERGE`                                                            | Use a standalone `db.query`. PostgreSQL 16 cannot nest it in a generated CTE.                    |

Standalone writes preserve the outer command's row count, column order in array mode and per-query parsers. They require a free trip and no pending context guards. An unguarded locking `SELECT` with `FOR UPDATE OF … SKIP LOCKED`, `NOWAIT` or `FOR NO KEY UPDATE` remains a read. Its locks end with the statement.

`SingleTripPgClient` rejects multiple statements, unrecognized `WITH` syntax and, inside the [optional compiler](./cross-await-fusion.md), `WITH` writes and `MERGE`. The raw step factory rejects data-changing CTE bodies and `MERGE` in either builder. `injectPgWriteGuardPredicate` throws `UnsupportedCapabilityError` when it cannot insert a guard.

## Bulk inserts and stored procedures

### Insert a set of rows

Prefer one `pgBulkInsert` from `singletrip/pg` over a loop of awaited inserts. Prepare all rows first. If the list of titles is empty, skip the insert and spend zero trips.

```ts
import { generateUuidV7 } from "singletrip";
import { pgBulkInsert } from "singletrip/pg";

const rows = titles.map((title) => [generateUuidV7(), title]);
if (rows.length > 0) {
  await session.db.query(
    pgBulkInsert({ table: "tasks", columns: ["id", "title"], rows, returning: ["id"] }),
  );
}
```

Use fixed table and column names, an optional schema and distinct columns. Supply 1–1,000 dense rows and at most 65,000 values. Each row needs one value per column. Allowed inputs are strings, finite numbers, booleans, bigints and null. Include a nonempty `returning` list when the caller needs results. Check the trigger, conflict and error behavior of one multi-row statement.

The [optional compiler](./cross-await-fusion.md) also supports this helper. It requires an explicit bulk insert for this pattern. In this example the caller decides whether to issue the statement before any SQL runs.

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

### Call a deployed procedure

For imperative work that must stay in the database, an existing procedure can expose one operation. For example, call `app.advance_total(steps integer, INOUT result integer)` with `await session.db.query(pgProcedure({ schema: "app", name: "advance_total", values: [3, 0] }))`. The response has command `CALL` and includes the output row if the procedure produces one.

- Deploy and audit the procedure separately. Review its authorization, concurrency, error handling, transaction behavior, triggers, runtime bounds and permissions.
- Use `pgProcedure` from `singletrip/pg` with fixed schema and procedure names (1–63 UTF-8 bytes each) and up to 100 positional parameters. Use `null` for an `OUT` placeholder. Values are bound separately.
- A top-level `CALL` costs one mutation trip through `PgSingleTripSession.db.query`. It cannot run via `asPgPool()`, a mutation step, a guarded read, capture or replay, or with pending context guards. For same-trip authorization, enforce access in the audited operation. [Eager verification](./auth-and-middleware.md) followed by a procedure requires a separate trip and can observe a different snapshot.

## How a guarded plan runs

`compilePgMutationPlan` builds one atomic `WITH` statement. Each guard uses `EXISTS`. Later checks use `CASE WHEN` to skip their query if the preceding check failed. The combined result gates each write's target rows. An insert selects input rows only if all checks pass. An update or delete keeps its own conditions.

`PostgresConnector` reports the first failing guard. Use [`session.inspectPlan()`](./debugging-and-sourcemaps.md#inspect-a-request) after settlement to check the guard names, steps and charged trips. For a guarded debit, test denial, no credit, spending the final credit and competing requests. Check persisted balances and audit rows independently. A planned step is no guarantee that a row changed.

Interactive transactions require separate trips for `BEGIN`, each operation and `COMMIT`, and can hold locks across network calls. SingleTrip rejects `BEGIN` and interactive Drizzle and Kysely transactions with `InteractiveTransactionForbiddenError`. When all changes must commit together, keep them in one statement or choose a transaction boundary outside SingleTrip.
