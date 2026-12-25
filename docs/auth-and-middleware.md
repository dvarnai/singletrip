# 0-RTT & Eager Auth Middleware

## The Golden Rule

**Shared middleware registers guards lazily (`0 RTT`); routes decide whether auth rides lazily with DB work or flushes eagerly before external side effects.**

If authentication middleware blindly awaits a session lookup (`RTT 1`) and authorization middleware awaits a membership lookup (`RTT 2`), every ordinary CRUD endpoint pays 3+ sequential round trips.

In `singletrip`, you write your auth guard definitions **once** via `session.addContextGuard(...)`, and consume them in two modes:

1. **Lazy mode (default, 1 RTT total).** Register checks without contacting PostgreSQL. Pending checks automatically protect supported reads and writes on that session, including batches. Use `session.readWithGuards` or `session.mutate` when you need extra checks local to one operation or an explicit outcome.
2. **Non-Lazy / Eager Mode (`session.verifyContextGuards`, 1 upfront RTT):** When a route acts **before** (or **without**) any database call—such as streaming from R2, calling an LLM, or charging Stripe—`await session.verifyContextGuards(...)` flushes all registered guards immediately in **1 fused round trip**.

---

## Recommended Pattern: Signed Claims + Live DB Revocation/RBAC Guard

Store `{ sessionId, userId, orgId }` in an HMAC/Ed25519-signed cookie or token:

1. **Edge Pre-Check (0 DB RTTs):** Verify the cryptographic signature, token expiration timestamp, and CSRF header using WebCrypto (`crypto.subtle`) _before_ opening a database session (`openHyperdriveSession` / `withHyperdriveSession` / `createPgSession`). Malformed or unsigned traffic is rejected at the Cloudflare edge without touching Hyperdrive.
2. **Register Lazy Context Guards (0 DB RTTs):** Register ordered guards on `session` via `session.addContextGuard(name, querySource)`. Because `normalizeQuerySource` accepts `{ sql, params }` (`pgSql`), `.toSQL()` (Drizzle), and `.compile()` (Kysely), you can pass **Drizzle builders, Kysely builders, or `pgSql` queries** directly without calling `.toSQL()` or `.compile()`:

```ts
import type { InferDatabaseSession } from "singletrip";

type AppSession = InferDatabaseSession<typeof createAppSession>;

export function registerAuthGuards(
  session: AppSession,
  claims: { sessionId: string; userId: string; orgId: string },
  requiredRole?: "admin" | "editor",
): void {
  // A failed session check skips the remaining guards and prevents row changes.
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

  // Evaluated second (_st_g1): only probed if auth:session_active passed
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

---

## Consuming Auth in Route Handlers (1 RTT Total)

### Automatic read guards

**For a read-only handler, issue ordinary queries on the same session.** The session applies pending context guards even to a single read. No flags, `readWithGuards` or `@fused` are required. This works with raw pg, Drizzle, Kysely and repository loaders that use the session.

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

PostgreSQL checks membership once and gates both reads in **one statement and one trip**. A guard passes when its query returns a row. `SELECT false` passes too, so use `SELECT 1 WHERE …`. Keep tenant filters on every data query. A successful membership check does not add filters to your SQL.

- **Allowed.** Each caller gets its normal result. An empty result is a successful read.
- **Denied.** PostgreSQL skips the protected result queries and all later checks. Every direct read in the statement rejects with `GuardRejectedError` naming the first failed guard. No caller's row decoder runs. The trip still counts.
- **Unsupported.** SingleTrip rejects the batch before dispatch. There is no unguarded fallback or automatic second trip. For a query that needs separate verification, explicitly [verify first](#non-lazy-eager-auth-acting-before-any-database-call), check the outcome and authorize a follow-up trip. This uses a separate database snapshot.

#### Which reads can run behind a guard?

Use one trusted, non-locking `SELECT` per guard and read. Joins, aggregates, nested selects, typed parameters, `ANY($1::uuid[])` and ordinary ordering and limits are supported. The automatic path rejects `WITH`, `SELECT INTO`, row locks, utility commands, SQL comments, escape or dollar-quoted strings, reserved `_st_` identifiers and known session-changing calls such as `nextval` and `set_config`. The validator conservatively rejects unquoted `WITH` and `FOR` tokens even in expressions. Prefer `::timestamptz` and `substring(title, 1, 2)` where appropriate. Bind data as parameters. Only use read-only functions, views and operators. The validator cannot prove their behavior, and PostgreSQL can still raise planning errors before evaluating a guard.

Each automatic read statement accepts up to 100 guards and 1,662 submitted reads, with up to 65,535 parameters across them before optimization. Number each query's placeholders consecutively from `$1`. For [mixed read/write statements](./mutations-and-guarded-ctes.md#pre-write-snapshot-reads), the narrower snapshot rules and both batching flags still apply.

### Read endpoints with explicit outcomes (`session.readWithGuards`)

Use `readWithGuards` to add route-specific guards or handle `{ ok: false, failedGuards }` in the handler. Pass `{}` to use only registered checks.

`session.readWithGuards` fuses all registered context guards, any route-specific read guards, and all handler reads into **1 SQL envelope**:

```ts
const outcome = await session.readWithGuards({}, async () => {
  const [viewer, deals] = await Promise.all([
    memberRepo.findById(claims.userId),
    dealRepo.listByOrg(claims.orgId),
  ]);
  return { viewer, deals };
});

if (!outcome.ok) {
  return guardFailureResponse(outcome.failedGuards);
}
return Response.json(outcome.data);
```

> In an explicit-only batch, reads can execute concurrently with the checks even when access is denied. Keep callbacks read-only, scope each query to the tenant and check `outcome.ok` before using data. Prefer automatic guards when the protected SQL itself should be skipped on denial.

If a direct read shares a statement with `readWithGuards` or `verifyContextGuards`, a shared context guard runs once. Denial rejects the direct read and returns a failed outcome to the explicit caller. A route-specific guard affects only its explicit outcome. Keep guard builders and their bound values stable. Conflicting versions of the same check in a mixed read statement cause rejection before dispatch.

The read callback runs while the guards are still being checked. With any context or route guard pending, the session rejects writes from that callback, including writes after an `await`, in a coalesced loader, or in a data-changing CTE with an outer `SELECT`. The same restriction applies to the `load` callback of `verifyContextGuards`. The guard query itself can still run. Keep these callbacks read-only and use [guarded mutation steps](./mutations-and-guarded-ctes.md) for writes that depend on the result.

### Write-only endpoints

**Register the guard and issue the write on the same session.** A write-only handler needs no preliminary `SELECT`. This Drizzle example lets an administrator rename the organization from the verified claims. The `WHERE` clause limits the change to that organization.

```ts
registerAuthGuards(session, claims, "admin"); // Middleware, 0 trips

const rename = await session.db
  .update(organizations)
  .set({ name: newName })
  .where(eq(organizations.id, claims.orgId))
  .returning({ id: organizations.id });
```

PostgreSQL checks the active session, then workspace access, and gates the update in **one statement and one trip**. A denial throws `GuardRejectedError` with the first failed guard. No target rows change. If both guards pass but the organization is missing, `rename` is an empty array. Statement-level triggers can still run when zero rows change.

| First operation after registration                                                                                           | What happens                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct read or read batch                                                                                                    | Pending checks gate all supported reads in that statement. A denial throws `GuardRejectedError`.                                                                                                                                                                                                                                                         |
| Supported direct write via pg, Drizzle or Kysely                                                                             | The session applies every pending guard. No batching flags or compiler are needed. [Unsupported SQL](./mutations-and-guarded-ctes.md#automatic-context-guards) fails before any trip.                                                                                                                                                                    |
| [Independent writes](./mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes) with `batchIndependentWrites` | One set of checks gates every write in the window. Denial rejects all callers, including [opted-in snapshot readers](./mutations-and-guarded-ctes.md#pre-write-snapshot-reads) in the same statement.                                                                                                                                                    |
| `session.mutate({ guards, steps })`                                                                                          | Add route-specific guards after the context guards and fix which steps belong together. On denial, inspect `outcome.failedGuards` or call `session.unwrap(outcome)` to throw. [Raw steps](./mutations-and-guarded-ctes.md#orm-agnostic-raw--kysely-mutation-steps-pgrawstepfactory--pgsql) need a `guarded` builder that applies the supplied predicate. |
| Supported write in a [compiled workflow](./cross-await-fusion.md)                                                            | The compiler runtime includes the auth guard in the same trip. A failed context guard throws `GuardRejectedError`.                                                                                                                                                                                                                                       |
| `session.verifyContextGuards()`                                                                                              | The check spends one trip on its own. Check the outcome and budget another trip for a subsequent write.                                                                                                                                                                                                                                                  |

Register checks before starting work. A new guard added before a batch dispatches joins the statement. Replacing a pending check while a direct query is queued invalidates the batch. A dispatched statement cannot include later registrations.

Direct reads and writes recheck pending guards on each separately budgeted trip. Successful eager verification clears the checks it verified unless you pass `retainGuardsForFollowUp: true`. A replacement registered during verification stays pending.

### Mapping Failed Guards to HTTP Status Codes (`session.unwrap` & `defaultGuardFailureMapper`)

When using `singletrip/hono`, `singletrip/itty`, or `singletrip/express` (see [HTTP Framework Integrations](./http-frameworks.md)), call `session.unwrap(outcome)` (or `unwrapGuardedOutcome(outcome)`) to throw `GuardRejectedError` and let the router middleware map failed guards automatically via `defaultGuardFailureMapper`. For custom fetch handlers:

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

---

## Non-Lazy (Eager) Auth: Acting Before Any Database Call

Some endpoints perform privileged work **before** touching application tables—or never query application tables at all:

- Streaming a private object from **Cloudflare R2** (`GET /api/files/:key`).
- Launching an **AI / LLM stream** (`OpenAI` / `Anthropic` / `Gemini`) or external webhook.
- Calling **Stripe / OAuth** before persisting the resulting receipt in Postgres.

Because you registered auth checks via `session.addContextGuard(...)`, you **do not** write a second imperative auth middleware. Simply call `await session.verifyContextGuards(...)` before the external action:

### Case A: Eager Auth + Non-DB Action Only (Still 1 RTT Total)

```ts
// Middleware already called registerAuthGuards(session, claims, "admin") -> 0 RTTs so far

const auth = await session.verifyContextGuards({
  // Optional: fuse loading the viewer/org row into the SAME 1-RTT check!
  load: () => memberRepo.findById(claims.userId),
});

if (!auth.ok) {
  return guardFailureResponse(auth.failedGuards);
}

// Safe: live DB revocation & RBAC verified in 1 RTT; total session RTTs = 1
const object = await env.ATTACHMENTS_BUCKET.get(fileKey);
return new Response(object?.body);
```

### Case B: Eager Auth -> External Side Effect -> Follow-Up DB Write (2 Authorized RTTs)

When an endpoint must verify auth in Postgres (`RTT 1`), call an external API, and then persist the result in Postgres (`RTT 2`), pass `followUpBudget`:

```ts
const auth = await session.verifyContextGuards({
  load: () => orgRepo.findById(claims.orgId),
  followUpBudget: {
    additionalTrips: 1,
    reason: "verify-auth-before-llm-call-then-persist-usage",
  },
});

if (!auth.ok) {
  return guardFailureResponse(auth.failedGuards);
}

// 1. External network call happens outside any DB transaction
const completion = await runExternalModel(auth.data);

// 2. Uses authorized RTT #2; already-verified context guards are NOT redundantly re-queried
await session.mutate({
  steps: {
    logUsage: usageRepo.recordStep({ orgId: claims.orgId, tokens: completion.tokens }),
  },
});
```

### Key Safety Properties of `verifyContextGuards`

1. **Fail-Closed Guarantee:** Calling `verifyContextGuards()` when zero context or explicit guards are registered throws an error immediately, preventing silent auth-bypass bugs if middleware was omitted on a route.
2. **Fused Single-Trip Check:** Even with 3 auth guards (`session`, `membership`, `feature_entitlement`) plus `load()`, all queries fuse into **1 round trip** (not 4 sequential round trips).
3. **Follow-up checks.** Pass `retainGuardsForFollowUp: true` to recheck live session revocation in the final direct write or mutation plan after a long-running external action.
