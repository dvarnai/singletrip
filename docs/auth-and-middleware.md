# Authorization in middleware and handlers

A common request makes three trips to PostgreSQL to check a session, look up membership and fetch data. Register the two checks in middleware and let the handler submit its query on the same session. PostgreSQL can do all three jobs in **one trip**.

Registering a guard costs zero trips. Until it runs, access is undecided. Choose when to check it based on the first protected action.

| First protected action                                                     | What to do                                                                | Database trips |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------- |
| [Read data](#automatic-read-guards)                                        | Start independent reads together on the request session.                  | 1              |
| [Change data](#write-only-endpoints)                                       | Issue a supported write directly, or use a plan for several fixed steps.  | 1              |
| [Fetch a private object or call another service](#external-actions)        | Verify access first. Include any independent reads needed for the action. | 1              |
| [Call another service and persist its result](#persist-an-external-result) | Verify access, call the service and authorize one follow-up write.        | 2 on success   |

See [how to organize a request](./eliminating-waterfalls.md) and [where to install middleware](./http-frameworks.md). All these patterns work at runtime.

## Automatic read guards

Start with one check and two reads. The example uses the user and organization from verified claims. In a larger application, move `addContextGuard` into middleware and keep the data queries in separate repositories. Pass each repository the same session.

```ts
import { pgSql, type PgSingleTripSession } from "singletrip/pg";

export async function loadWorkspace(
  session: PgSingleTripSession,
  userId: string,
  orgId: string,
) {
  // Middleware can do this at the start of the request, in zero trips.
  session.addContextGuard(
    "auth:workspace_access",
    pgSql`SELECT 1 FROM members WHERE id = ${userId} AND org_id = ${orgId}`,
  );

  const [org, deals] = await Promise.all([
    session.db.query<{ name: string }>("SELECT name FROM organizations WHERE id = $1", [
      orgId,
    ]),
    session.db.query<{ total: number }>(
      "SELECT count(*)::int AS total FROM deals WHERE org_id = $1",
      [orgId],
    ),
  ]);
  return { name: org.rows[0]?.name, total: deals.rows[0]?.total };
}
```

PostgreSQL checks membership once and gates both reads in the same statement. A guard passes if it returns **any row**. Both `SELECT false` and `SELECT count(*) FROM members` return a row even when access should fail. Use `SELECT 1 FROM … WHERE …`. The guard controls access to the statement. Keep the tenant filter in each query to restrict the rows it selects.

- **Allowed.** Each caller gets its own result. An empty result is a successful read.
- **Denied.** PostgreSQL skips later automatic checks and the protected result queries. Each direct caller receives `GuardRejectedError` naming the first failed guard. No caller's row decoder runs. The trip still counts.
- **Unsupported.** SingleTrip rejects the batch before dispatch. Check the [SQL limits](#supported-queries) before changing your authorization strategy.

## Register once on the request session

Validate credentials and request inputs before issuing SQL. Reject invalid claims locally when possible. Use the verified identity for live checks such as session revocation and membership. If a route accepts a target organization from the URL, check access to that exact organization and use its ID in every query.

Pass an unexecuted Drizzle or Kysely builder, or a `pgSql` query, to `addContextGuard`. `normalizeQuerySource` accepts `.toSQL()`, `.compile()` and `{ sql, params }`. Awaiting a builder in middleware would spend the trip before the handler runs.

This Drizzle middleware assumes an application factory `createAppSession` that returns the session, plus the application's schema and query helpers.

```ts
import type { InferDatabaseSession } from "singletrip";

type AppSession = InferDatabaseSession<typeof createAppSession>;

export function registerAuthGuards(
  session: AppSession,
  claims: { sessionId: string; userId: string; orgId: string },
  requiredRole?: "admin" | "editor",
): void {
  // Register the live session check before the role check.
  session.addContextGuard(
    "auth:session_active",
    session.db
      .select({ id: authSessions.id })
      .from(authSessions)
      .where(
        and(
          eq(authSessions.id, claims.sessionId),
          eq(authSessions.userId, claims.userId),
          isNull(authSessions.revokedAt),
          gt(authSessions.expiresAt, sql`now()`),
        ),
      ),
  );

  session.addContextGuard(
    "auth:workspace_access",
    session.db
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.id, claims.userId),
          eq(members.orgId, claims.orgId),
          requiredRole ? eq(members.role, requiredRole) : undefined,
        ),
      ),
  );
}
```

Set all guards before starting queries. A new check can join a pending automatic batch until dispatch. Replacing a pending check while a direct query is queued invalidates the batch. No later registration can protect a statement already sent.

## Write-only endpoints

The handler can go straight to the write. This example uses the two Drizzle checks above and a validated name from the request.

```ts
registerAuthGuards(session, claims, "admin");

const [renamed] = await session.db
  .update(organizations)
  .set({ name: newName })
  .where(eq(organizations.id, claims.orgId))
  .returning({ id: organizations.id });

if (!renamed) {
  return new Response("Organization not found", { status: 404 });
}
return Response.json(renamed);
```

The active session check, role check and update take **one trip**. A denial throws `GuardRejectedError` and leaves target rows unchanged. After authorization succeeds, zero returned rows mean the write matched nothing. Statement-level triggers can run even when no rows change.

| If the handler needs more                                           | Use                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A fixed set of writes or extra route checks                         | [`session.mutate({ guards, steps })`](./mutations-and-guarded-ctes.md). Context checks precede route checks. Inspect the outcome or use `session.unwrap`. [Raw steps](./mutations-and-guarded-ctes.md#raw-sql-and-kysely-steps) must apply the supplied predicate. |
| Independent writes that may run in either order and commit together | [`batchIndependentWrites`](./mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes). Start eligible writes together. Pending checks gate the batch once.                                                                                          |
| Independent reads alongside those writes                            | Opt in to [pre-write snapshot reads](./mutations-and-guarded-ctes.md#pre-write-snapshot-reads) only when old data is acceptable. For new values, use `RETURNING`.                                                                                                  |

Direct reads and writes recheck pending guards on every separately budgeted trip. See [guard lifetimes after eager verification](#external-actions).

## Explicit read outcomes

Use `session.readWithGuards` when the route has its own check or needs to handle a denial locally. Pass `{}` to use only registered checks. Here the repositories share the request session. Both reads start together and share one trip with the checks.

```ts
registerAuthGuards(session, claims);
const outcome = await session.readWithGuards({}, async () => {
  const [organization, deals] = await Promise.all([
    orgRepo.findById(claims.orgId),
    dealRepo.listByOrg(claims.orgId),
  ]);
  return { organization, deals };
});

if (!outcome.ok) {
  return guardFailureResponse(outcome.failedGuards);
}
return Response.json(outcome.data);
```

The callback starts **before** the check results arrive. In a batch containing only explicit checks and their loaders, PostgreSQL can run the reads even on denial. Use automatic guards when the protected SQL itself should be skipped. Keep callbacks read-only, scope every query to the tenant and check `outcome.ok` before releasing data or performing external work.

If a direct read joins the statement, it shares the pending context checks. On denial, the direct read rejects and the explicit caller gets a failed outcome. A route-specific read guard only affects its explicit outcome. Keep guard builders and their parameters stable. Conflicting versions of a shared check cause rejection before dispatch.

With checks pending, the session rejects writes inside a guarded read callback, including after an `await`, in a coalesced loader or in a data-changing CTE with an outer `SELECT`. This also applies to the `load` callback below. The check itself may still spend a trip.

## External actions

Before sending private data, accessing storage or calling a paid service, make sure authorization has succeeded. If no protected database operation has run yet, call `verifyContextGuards`. Include independent reads in `load` so they can share the check's trip. Keep `load` subject to the same [read-only rules](#explicit-read-outcomes).

```ts
registerAuthGuards(session, claims, "admin");
const auth = await session.verifyContextGuards();
if (!auth.ok) {
  return guardFailureResponse(auth.failedGuards);
}

const key = `organizations/${claims.orgId}/report.pdf`;
const report = await env.ATTACHMENTS_BUCKET.get(key);
return report ? new Response(report.body) : new Response(null, { status: 404 });
```

This uses one database trip. A denied request never reads the object. If neither pending context guards nor explicit `guards` are supplied, `verifyContextGuards` throws. On success it marks the checked context guards as verified. A replacement registered during verification stays pending.

### Persist an external result

If the write needs the external result, budget a second trip. This example assumes a repository bound to the same session and a guarded step that records the provider's usage.

```ts
registerAuthGuards(session, claims, "admin");
const auth = await session.verifyContextGuards({
  followUpBudget: { additionalTrips: 1, reason: "persist-model-usage" },
  retainGuardsForFollowUp: true,
});
if (!auth.ok) {
  return guardFailureResponse(auth.failedGuards);
}

const completion = await runExternalModel();
session.unwrap(
  await session.mutate({
    steps: {
      logUsage: usageRepo.recordStep({ orgId: claims.orgId, tokens: completion.tokens }),
    },
  }),
);
```

`followUpBudget` grants a session-wide allowance only after verification succeeds. For an allowance limited to one callback, use [`withAdditionalBudget`](./eliminating-waterfalls.md) around the follow-up instead. `retainGuardsForFollowUp: true` makes the final write recheck permissions against its own snapshot. A denial or failure on that write cannot undo the external call. Decide how to reconcile the result and prevent duplicate calls before retrying.

## HTTP status codes

Direct queries throw on a denied guard. For explicit outcomes, call `session.unwrap(outcome)` or `unwrapGuardedOutcome(outcome)` to throw the same `GuardRejectedError`. The [HTTP adapters](./http-frameworks.md) use `defaultGuardFailureMapper` to select the first matching category across all failed names.

| Guard name                                                                                       | HTTP status |
| ------------------------------------------------------------------------------------------------ | ----------- |
| `unauthenticated` or a name starting with `auth:session`, `auth:token` or `auth:unauthenticated` | 401         |
| Other names starting with `auth:`, `role:` or `permission:`                                      | 403         |
| Other checks, including `domain:`                                                                | 409         |

A custom fetch handler can map its own names. For example, this handler recognizes the session guard used above.

```ts
export function guardFailureResponse(failedGuards: readonly string[]): Response {
  if (failedGuards.includes("auth:session_active")) {
    return Response.json({ code: "unauthorized" }, { status: 401 });
  }
  if (failedGuards.some((name) => name.startsWith("auth:"))) {
    return Response.json({ code: "forbidden", failedGuards }, { status: 403 });
  }
  return Response.json({ code: "precondition_failed", failedGuards }, { status: 409 });
}
```

## Supported queries

Use one trusted, non-locking `SELECT` per automatic read and guard. Joins, aggregates, nested selects, typed parameters, `ANY($1::uuid[])` and ordinary ordering and limits are supported. Bind values and number each query's placeholders consecutively from `$1`.

- Automatic reads reject `WITH`, `SELECT INTO`, row locks, utility commands, SQL comments, escape or dollar-quoted strings, reserved `_st_` identifiers and known session-changing calls such as `nextval` and `set_config`. Unquoted `WITH` and `FOR` tokens can be rejected even in expressions. Prefer `::timestamptz` and `substring(title, 1, 2)` where appropriate.
- Use only read-only functions, views and operators. The validator cannot prove their behavior. PostgreSQL can still raise planning errors before evaluating a guard.
- An automatic read statement supports up to 100 guards, 1,662 submitted reads and 65,535 total parameters before optimization. [Automatic writes](./mutations-and-guarded-ctes.md#automatic-context-guards) and [mixed batches](./mutations-and-guarded-ctes.md#pre-write-snapshot-reads) have narrower rules.

For an unsupported query, first try expressing the same check and operation in one supported statement. Only verify separately if the application can tolerate a change in permissions between snapshots. Check the outcome and explicitly allow the extra trip.
