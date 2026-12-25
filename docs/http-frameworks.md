# HTTP Framework Integrations (`Hono`, `itty-router`, `Express`)

`singletrip` provides zero-hard-dependency subpath adapters for **Hono** (`singletrip/hono`), **`itty-router`** (`singletrip/itty`), and **Express** (`singletrip/express`).

Each adapter factory (`createHonoSingleTrip`, `createIttySingleTrip`, `createExpressSingleTrip`) infers your concrete `SingleTripSession` type **once** from your session factory (`openHyperdriveSession`, `withDrizzle(openHyperdriveSession(...))`, `createPgSession`, `createDrizzlePgSession`, or custom connector) and returns a bound toolkit (`middleware` / `wrapRouter`, `getSession`, `lazyAuth`, `eagerAuth`, `errorHandler`):

- **Zero `<AppSession>`, `PgSingleTripSession`, or `DrizzlePgSession` casts on routes:** `toolkit.getSession(req)` and `toolkit.lazyAuth((req, session) => ...)` infer your full typed `session` automatically—whether you use raw `pg` / Kysely (`singletrip/pg`) or first-party Drizzle (`singletrip/drizzle`).
- **Zero bundle bloat:** Structurally typed with no runtime imports of `hono`, `itty-router`, or `express` inside `singletrip`.
- **Instance-isolated `WeakMap` storage:** Request sessions are bound per toolkit instance and garbage-collected automatically.

---

## Common Capabilities Across All Three Toolkits

1. **Strictly Request-Scoped Lifecycle & Teardown:** Binds one fresh `SingleTripSession` per HTTP request and closes per-invocation pools (such as Cloudflare Hyperdrive `pg.Pool`) automatically when the request completes.
2. **Lazy Auth (`0 RTT`) & Eager Auth (`1 RTT`):** Pair `toolkit.lazyAuth(...)` for DB routes with `toolkit.eagerAuth(...)` for routes acting before any DB call (R2, LLMs, Stripe).
3. **Automatic status mapping.** A [direct write with pending context guards](./auth-and-middleware.md#write-only-endpoints) throws `GuardRejectedError` on denial. For `readWithGuards` and `mutate`, call `session.unwrap(outcome)` or `unwrapGuardedOutcome(outcome)` to throw the same error. The toolkit maps it to JSON responses via `defaultGuardFailureMapper`.
   - `auth:session*` / `auth:token*` / `unauthenticated` -> **`401 Unauthorized`**
   - `auth:*` / `role:*` / `permission:*` -> **`403 Forbidden`**
   - `domain:*` (or other guards) -> **`409 Conflict`**
4. **Automatic RTT Observability Headers:** Appends `x-singletrip-rtt: <count>` and `server-timing: singletrip;desc="1 RTT (4 stmts, 2 coalesced)"` unless `telemetryHeaders: false` is configured.

---

## 1. Hono (`singletrip/hono`)

Exports: `createHonoSingleTrip`, `singleTripHonoErrorHandler`.

```ts
import { Hono } from "hono";
import type { Context } from "hono";
import { openHyperdriveSession } from "singletrip/cloudflare";
import { withDrizzle } from "singletrip/drizzle";
import { createHonoSingleTrip, singleTripHonoErrorHandler } from "singletrip/hono";

type Env = { Bindings: { DATABASE: { connectionString: string } } };

const app = new Hono<Env>();

const st = createHonoSingleTrip({
  createSession: (c: Context<Env>) =>
    withDrizzle(openHyperdriveSession({ binding: c.env.DATABASE }), { schema }),
});

app.onError(st.errorHandler);
app.use("*", st.middleware);

// 0-RTT lazy auth on /api/* (`session` is inferred automatically!)
app.use(
  "/api/*",
  st.lazyAuth((c, session) => {
    const actorId = c.req.header("x-actor-id");
    if (!actorId) {
      return Response.json({ code: "unauthorized" }, { status: 401 });
    }
    session.addContextGuard(
      "auth:workspace_admin",
      session.db.select({ id: members.id }).from(members).where(eq(members.id, actorId)),
    );
    return undefined;
  }),
);

// 1-RTT DB route: lazy guard + mutation run together in 1 CTE round trip
app.post("/api/deals", async (c) => {
  const session = st.getSession(c);
  const results = session.unwrap(
    await session.mutate({
      steps: { deal: dealRepo(session).createStep(await c.req.json()) },
    }),
  );
  return c.json(results.deal[0], 201);
});

// Eager 1-RTT auth before non-DB R2 download
app.get("/api/files/:key", st.eagerAuth(), async (c) => {
  return fetchFromR2(c.req.param("key"));
});
```

---

## 2. `itty-router` (`singletrip/itty`)

Exports: `createIttySingleTrip`, `singleTripIttyErrorHandler`.

Because `itty-router` middlewares return `undefined` to continue rather than wrapping `await next()`, `st.wrapRouter(router)` wraps `router.fetch` to manage the Hyperdrive pool lifecycle, catch `GuardRejectedError`, and attach RTT telemetry headers:

```ts
import { AutoRouter } from "itty-router";
import { openHyperdriveSession } from "singletrip/cloudflare";
import { withDrizzle } from "singletrip/drizzle";
import { createIttySingleTrip, singleTripIttyErrorHandler } from "singletrip/itty";

type Env = { DATABASE: { connectionString: string } };

const st = createIttySingleTrip({
  createSession: ({ env }: { request: Request; env: Env; ctx: ExecutionContext }) =>
    withDrizzle(openHyperdriveSession({ binding: env.DATABASE }), { schema }),
});

const router = AutoRouter({ catch: st.errorHandler });

const requireAuth = st.lazyAuth((request, session) => {
  const actorId = request.headers.get("x-actor-id");
  if (!actorId) {
    return Response.json({ code: "unauthorized" }, { status: 401 });
  }
  session.addContextGuard(
    "auth:workspace_admin",
    session.db.select({ id: members.id }).from(members).where(eq(members.id, actorId)),
  );
  return undefined;
});

router.get("/api/deals", requireAuth, async (request) => {
  const session = st.getSession(request);
  const data = session.unwrap(
    await session.readWithGuards({}, () => dealRepo(session).listByOrg(orgId)),
  );
  return { deals: data };
});

router.get("/api/files/:key", requireAuth, st.eagerAuth(), async (request) => {
  return streamExternalObject(request);
});

export default {
  fetch: st.wrapRouter(router),
};
```

---

## 3. Express (`singletrip/express`)

`createExpressSingleTrip` and `singleTripExpressErrorHandler` integrate with Express. The response close listener attempts managed session cleanup once. Both a synchronous throw and a rejected promise from `close` are handled as best-effort cleanup after the response. Log failures inside your session factory's close callback if you need to observe them.

In Express, `st.middleware` hooks `res.writeHead` to emit `x-singletrip-rtt` and `Server-Timing` headers _before_ headers flush to the socket, hooks `res.once("close")` for optional per-request client cleanup, and pairs with `st.errorHandler` (or standalone `singleTripExpressErrorHandler`) to format `GuardRejectedError`:

```ts
import express from "express";
import { createDrizzlePgSession } from "singletrip/drizzle";
import {
  createExpressSingleTrip,
  singleTripExpressErrorHandler,
} from "singletrip/express";
import { adaptNodePgPool } from "singletrip/pg";

const app = express();
app.use(express.json());
const sharedClient = adaptNodePgPool(pool);

const st = createExpressSingleTrip({
  createSession: () => createDrizzlePgSession({ client: sharedClient, schema }),
});

app.use(st.middleware);

app.use(
  "/api",
  st.lazyAuth((req, res, session) => {
    const actorId = req.header("x-actor-id");
    if (!actorId) {
      res.status(401).json({ code: "unauthorized" });
      return;
    }
    session.addContextGuard(
      "auth:workspace_admin",
      session.db.select({ id: members.id }).from(members).where(eq(members.id, actorId)),
    );
  }),
);

app.get("/api/deals", async (req, res) => {
  const session = st.getSession(req);
  const deals = session.unwrap(
    await session.readWithGuards({}, () => dealRepo(session).listByOrg(orgId)),
  );
  res.json({ deals });
});

app.post("/api/ai/stream", st.eagerAuth(), (_req, res) => {
  res.json({ status: "started_after_1_rtt_eager_auth" });
});

app.use(st.errorHandler);
```
