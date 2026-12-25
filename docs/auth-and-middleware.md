# 0-RTT & Eager Auth Middleware

## The Golden Rule

**Shared middleware registers guards lazily (`0 RTT`); routes decide whether auth rides lazily with DB work or flushes eagerly before external side effects.**

If authentication middleware blindly awaits a session lookup (`RTT 1`) and authorization middleware awaits a membership lookup (`RTT 2`), every ordinary CRUD endpoint pays 3+ sequential round trips.

In `singletrip`, you write your auth guard definitions **once** via `session.addContextGuard(...)`, and consume them in two modes:

1. **Lazy Mode (default, 1 RTT total):** Edge WebCrypto pre-filters bad tokens (`0 RTT`), and live DB guards fuse into the handler's single `session.readWithGuards(...)` or `session.mutate(...)` round trip.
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

### Read Endpoints (`session.readWithGuards`)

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

> **Security Note:** On `readWithGuards`, all fused `SELECT` queries run in the same single round trip; never serialize `outcome.data` when `outcome.ok === false`, and always scope repository reads by `claims.orgId`.

The read callback runs while the guards are still being checked. With any context or route guard pending, the session rejects writes from that callback, including writes after an `await`, in a coalesced loader, or in a data-changing CTE with an outer `SELECT`. The same restriction applies to the `load` callback of `verifyContextGuards`. The guard query itself can still run. Keep these callbacks read-only and use [guarded mutation steps](./mutations-and-guarded-ctes.md) for writes that depend on the result.

### Write Endpoints (`session.mutate`)

**A write-only handler needs no preliminary `SELECT`.** Middleware can register auth guards with `session.addContextGuard` and the handler can go straight to `session.mutate({ steps })` on the same session. The session includes the pending checks even if the plan omits `guards`.

For example, an administrator can rename the organization from the verified claims. The Drizzle step below limits the update to the organization checked by `registerAuthGuards`.

```ts
registerAuthGuards(session, claims, "admin"); // Middleware, 0 trips

const outcome = await session.mutate({
  steps: {
    rename: session.step
      .update(organizations)
      .set({ name: newName })
      .where(eq(organizations.id, claims.orgId))
      .returning({ id: organizations.id }),
  },
});
const { rename } = session.unwrap(outcome);
```

PostgreSQL checks the active session, then workspace access, then any route-specific `guards` in one statement. A failed check prevents the target row changes. The outcome contains `ok: false` and `failedGuards`, and `session.unwrap` throws `GuardRejectedError`. A successful check with no matching organization returns an empty `rename` array. Statement-level triggers can still run when zero rows change.

| First operation after registering an auth guard                   | What happens                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Direct `session.db` write outside fusion                          | Rejected before dispatch, even with [both batching options](./mutations-and-guarded-ctes.md#pre-write-snapshot-reads) enabled. No guard or write is sent.                                                                                              |
| `session.mutate({ steps })`                                       | The session includes the auth guard and gates the write in one trip. For [raw steps](./mutations-and-guarded-ctes.md#orm-agnostic-raw--kysely-mutation-steps-pgrawstepfactory--pgsql), supply a `guarded` builder that applies the supplied predicate. |
| Supported write in a [compiled workflow](./cross-await-fusion.md) | The compiler runtime includes the auth guard in the same trip. A failed context guard throws `GuardRejectedError`.                                                                                                                                     |
| `session.verifyContextGuards()`                                   | The check spends one trip on its own. Check the outcome and budget another trip for a subsequent write.                                                                                                                                                |

Register checks before starting work. A guard added while direct writes are queued blocks dispatch. A verification already in flight cannot mark a newly registered or replaced guard as satisfied.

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
3. **No Redundant Guard Re-Execution:** Once `verifyContextGuards()` passes, those context guards are marked satisfied for the rest of the session so a follow-up `session.mutate()` does not re-run them. Pass `retainGuardsForFollowUp: true` if you explicitly want long-running external workflows to re-assert live session revocation inside the final `mutate()` CTE.
