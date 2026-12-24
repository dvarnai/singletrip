# Eliminating `READ -> CHECK (JS) -> READ / WRITE` Waterfalls

One of the most common backend anti-patterns is interleaving sequential `await` database queries with JavaScript `if (...)` checks:

```ts
// Classic 3-RTT waterfall anti-pattern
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

Because JavaScript suspends an `async` function at every `await`, the runtime cannot see `getDeal` until `getMember` returns over the network, and cannot see `getOrg` until `getDeal` returns.

> **Automatic Compile-Time Option (`@fused` & `"use singletrip"`):** When using `singletrip/compiler` (`singleTripVitePlugin` / `singleTripEsbuildPlugin`), you can decorate service classes/methods with `@fused` or add `"use singletrip";` to route handlers and let `singletrip` compile sequential `READ -> CHECK (JS) -> READ / WRITE` code into a **1-RTT CTE plan automatically**—see [Cross-`await` Query Fusion](./cross-await-fusion.md). When working without a build plugin, follow the runtime playbook below.

---

## How `singletrip` Handles Legacy Waterfalls Today

- **Strict Default (`maxRoundTrips: 1`):** By default, `getMember` consumes Round Trip #1, your JS check runs, and `getDeal` immediately throws `RoundTripBudgetExceededError`—catching accidental waterfalls in development and CI before they ship.
- **Migrating existing code.** Grant additional trips to a session or scope them to a callback.
  - Per-session: `createPgSession({ client, sessionOptions: { maxRoundTrips: 4 } })`
  - Scoped to one legacy call: `await session.withAdditionalBudget(2, "legacy-approval-flow", () => legacyService())`
  - Every extra round trip is still recorded in `session.metrics().history` and `Server-Timing` headers so you can track down and refactor multi-RTT endpoints one by one.

---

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

## Recommended Playbook: Turning Waterfalls into 1 RTT

### 1. Hoist Independent Reads First (`Promise.all`), Run JS Checks After

If Query B's parameters do **not** depend on Query A's output, never `await` Query A just to run a JS check before firing Query B. Issue all reads concurrently so `singletrip` fuses them into **1 CTE round trip**, then run your arbitrary JavaScript checks (custom error classes, Zod schemas, policy helpers) in memory without another database call.

```ts
// 1 RTT: both queries fuse automatically on the microtask boundary
const [member, deal] = await Promise.all([getMember(actorId), getDeal(dealId)]);

// Run rich JavaScript checks locally in memory (0 extra RTTs)
if (!member || member.role !== "admin") {
  throw new ForbiddenError();
}
if (!deal) {
  throw new NotFoundError();
}
```

> **Tip:** If `getMember` is an authorization check and `getDeal` is heavy, register the auth check via `session.addContextGuard("auth:admin", ...)` and run `session.readWithGuards({}, () => getDeal(dealId))`—both still run in **1 RTT**, and `session.unwrap(...)` maps failed guards directly to `401`/`403`.

---

### 2. Move Preconditions Before Writes into SQL Guards (`session.mutate`)

Never do `const row = await read(); if (!check(row)) throw ...; await write();`. Beyond costing 2+ round trips, checking state in JavaScript before an unlocked `UPDATE` creates a **TOCTOU (time-of-check to time-of-use) race condition** under concurrency.

Push every SQL-expressible check (existence, RBAC role, tenant ownership, credit/quota balance, state-machine status) into `guards` inside `session.mutate({ guards, steps })`:

```ts
// 1 RTT atomic Guarded CTE (lazy CASE WHEN + One-Time Filter short-circuit)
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
        .where(eq(organizations.id, orgId))
        .returning({ credits: organizations.credits }),
    },
  }),
);
```

- Guards accept **Drizzle builders**, **Kysely builders**, or **`pgSql` raw queries** directly (no `.toSQL()` or `.compile()` needed).
- Guards evaluate lazily in declaration order via `CASE WHEN`: if `"auth:is_admin"` fails, `"domain:has_credits"` and `"debit"` are never scanned (`Actual Loops: 0`).
- `session.unwrap(...)` (or a custom `GuardFailureMapper`) translates the exact failed guard name (`"auth:is_admin"` -> `403`, `"domain:has_credits"` -> `409`) into a typed `GuardRejectedError`.

---

### 3. Fold Dependent Lookups (`READ A -> A.foreignId -> READ B`) into Joins or Subqueries

When Query B needs a foreign key from Query A (`const deal = await getDeal(dealId); const org = await getOrg(deal.orgId);`), eliminate the JS round-trip hop by letting PostgreSQL resolve the foreign key in the same trip:

- **Option A — Relational Query or `JOIN`:**
  Use Drizzle relational queries (`session.db.query.deals.findFirst({ where: ..., with: { organization: true } })`), a Kysely `.innerJoin(...)`, or raw SQL `JOIN`, then run your JS checks on both `deal` and `deal.organization`.
- **Option B — Subquery Filter Inside `Promise.all`:**
  Keep the two queries separate and fuse them in `Promise.all` by filtering `organizations` via a subquery (`WHERE id = (SELECT org_id FROM deals WHERE id = $1)`). Both queries still fuse into **1 wire RTT**.

---

### 4. Replace `for (...) { await ... }` Loops with `CoalescingRepository`

Outside a compiled batch, sequential `for (const item of items) { await dealRepo.findById(item.id) }` loops burn `N` round trips. Bind a request-scoped `CoalescingRepository` (any ORM/raw `pg`) or `DrizzleTableRepository` (`const dealRepo = new DealRepository(session)`) and call `await dealRepo.findByIds(ids)` (or `Promise.all(items.map((item) => dealRepo.findById(item.id)))`) so duplicate keys deduplicate and all keys collapse into a single `WHERE id = ANY(...)` / `IN (...)` query inside the current 1-RTT batch.

---

### 5. Pre-Generate Client UUIDv7s Instead of `INSERT parent -> read ID -> INSERT child`

Generate entity IDs upfront in memory via `generateUuidV7()` (see [Client-Side UUIDv7 IDs](./client-side-ids.md)) so parent and child rows share the foreign key before talking to PostgreSQL and execute together inside one `session.mutate({ steps })` CTE.

---

For small independent input lists, the [compiler can batch](./cross-await-fusion.md#batch-independent-lookups) a complete `for...of` or `Promise.all(ids.map(...))` workflow with up to 100 scalar keys. A list obtained from a database query requires a different approach. Use a set predicate, `pgRelatedRows` for bounded children or `pgAncestors` for a bounded parent chain. Use `pgBulkInsert` when a single insert has the intended semantics. Check the [trigger and procedure constraints](./mutations-and-guarded-ctes.md#bulk-inserts-and-stored-procedures) before replacing sequential writes.

## When You _Genuinely_ Need 2 Round Trips

Some checks truly cannot run inside PostgreSQL before a write—for example:

- Verifying an `argon2` / `bcrypt` password hash in JavaScript before inserting a session row.
- Calling an external API (Stripe, R2 upload, webhook verification) after authorization and before committing a database write.
- Running an opaque third-party JS rules engine on a complex JSON payload before mutating state.

For these legitimate 2-stage flows, make the boundary explicit rather than disabling `maxRoundTrips` globally:

1. **Upfront auth + read before external I/O:** Use `await session.verifyContextGuards({ load: () => ..., followUpBudget: { additionalTrips: 1, reason: "post-stripe-capture" } })` (see [0-RTT & Eager Auth Middleware](./auth-and-middleware.md)).
2. **Explicit stage-2 write allowance:** Use `await session.withAdditionalBudget(1, "password-hash-verified", () => ...)` so `session.metrics().history` records the exact reason for Round Trip #2.
