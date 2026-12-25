# HTTP adapters

Use one SingleTrip session for the entire request, from the first authorization check to the last repository call. The adapter creates it, makes it available to handlers and runs any cleanup your factory provides.

| Framework                   | Bind the session               | Retrieve it              |
| --------------------------- | ------------------------------ | ------------------------ |
| [Hono](#hono)               | `app.use("*", st.middleware)`  | `st.getSession(c)`       |
| [itty-router](#itty-router) | `fetch: st.wrapRouter(router)` | `st.getSession(request)` |
| [Express](#express)         | `app.use(st.middleware)`       | `st.getSession(req)`     |

Install the adapter once on the router. Its `createSession` factory runs per request. Pass that session to repositories, including those called by other services. A new session per repository would separate the checks, batches and budgets.

The examples use a local application helper `verifyClaims` that validates the authorization header and returns `{ userId, orgId }` or `null` without querying PostgreSQL. Each example assumes a separate application.

## Hono

Use `createHonoSingleTrip` from `singletrip/hono`. This Worker registers an administrator check in middleware. A request to `/api/summary` spends one database trip on the check and both reads. A request to `/api/report` verifies access before asking an external service for the report.

```ts
import { Hono, type Context } from "hono";
import { openHyperdriveSession } from "singletrip/cloudflare";
import { createHonoSingleTrip } from "singletrip/hono";
import { pgSql } from "singletrip/pg";
import { fetchReport, verifyClaims } from "./app.js";

type Env = {
  Bindings: { DATABASE: { connectionString: string } };
  Variables: { orgId: string };
};

const app = new Hono<Env>();
const st = createHonoSingleTrip({
  createSession: (c: Context<Env>) => openHyperdriveSession({ binding: c.env.DATABASE }),
});

app.onError(st.errorHandler);
app.use("*", st.middleware);
app.use(
  "/api/*",
  st.lazyAuth(async (c, session) => {
    const claims = await verifyClaims(c.req.header("authorization"));
    if (!claims) {
      return c.json({ code: "unauthorized" }, 401);
    }
    c.set("orgId", claims.orgId);
    session.addContextGuard(
      "auth:workspace_admin",
      pgSql`SELECT 1 FROM members
            WHERE id = ${claims.userId} AND org_id = ${claims.orgId} AND role = 'admin'`,
    );
    return undefined;
  }),
);

app.get("/api/summary", async (c) => {
  const { db } = st.getSession(c);
  const orgId = c.get("orgId");
  const [org, deals] = await Promise.all([
    db.query<{ name: string }>("SELECT name FROM organizations WHERE id = $1", [orgId]),
    db.query<{ total: string }>("SELECT count(*) AS total FROM deals WHERE org_id = $1", [
      orgId,
    ]),
  ]);
  return c.json({ name: org.rows[0]?.name, total: deals.rows[0]?.total });
});

app.get("/api/report", st.eagerAuth(), (c) => fetchReport(c.get("orgId")));

export default app;
```

`lazyAuth` registers checks in zero database trips. The summary route relies on [automatic read guards](./auth-and-middleware.md#automatic-read-guards). On the report route, `eagerAuth()` spends one trip and calls the next handler only if access is granted. Here `fetchReport(orgId)` returns a `Promise<Response>`.

## itty-router

Use `createIttySingleTrip` from `singletrip/itty`. Wrap the router's `fetch` so the adapter can manage the session throughout route execution. Here the [`loadWorkspace` helper](./auth-and-middleware.md#automatic-read-guards) registers its own membership check and starts both tenant-scoped reads together. Save that helper in `workspace.ts`.

```ts
import { AutoRouter } from "itty-router";
import { openHyperdriveSession } from "singletrip/cloudflare";
import { createIttySingleTrip } from "singletrip/itty";
import { verifyClaims } from "./app.js";
import { loadWorkspace } from "./workspace.js";

type Env = { DATABASE: { connectionString: string } };

const st = createIttySingleTrip({
  createSession: ({ env }: { request: Request; env: Env; ctx: unknown }) =>
    openHyperdriveSession({ binding: env.DATABASE }),
});
const router = AutoRouter({ catch: st.errorHandler });

router.get("/api/workspace", async (request) => {
  const claims = await verifyClaims(request.headers.get("authorization"));
  if (!claims) {
    return Response.json({ code: "unauthorized" }, { status: 401 });
  }
  return loadWorkspace(st.getSession(request), claims.userId, claims.orgId);
});

export default { fetch: st.wrapRouter(router) };
```

When several routes share a check, move its registration into `st.lazyAuth((request, session, env, ctx) => …)`. Return `undefined` to continue or a `Response` to end the request. For external actions, put `st.eagerAuth()` after that middleware and before the handler.

## Express

Use `createExpressSingleTrip` from `singletrip/express`. Share a Node.js pool across requests and create a fresh session over it each time. This Express 5 example calls the [`renameOrganization` helper](../README.md#guards-and-writes) from `organization.ts`. Its administrator check and direct update share one trip. `RETURNING` supplies the ID for the response.

```ts
import express from "express";
import pg from "pg";
import { createExpressSingleTrip } from "singletrip/express";
import { adaptNodePgPool, createPgSession } from "singletrip/pg";
import { verifyClaims, parseName } from "./app.js";
import { renameOrganization } from "./organization.js";

const app = express();
const client = adaptNodePgPool(new pg.Pool());
const st = createExpressSingleTrip({
  createSession: () => createPgSession({ client }),
});

app.use(express.json());
app.use(st.middleware);

app.patch("/api/organization", async (req, res) => {
  const claims = await verifyClaims(req.header("authorization"));
  if (!claims) {
    res.status(401).json({ code: "unauthorized" });
    return;
  }
  const name = parseName(req.body);
  if (!name) {
    res.status(400).json({ code: "invalid_name" });
    return;
  }

  const session = st.getSession(req);
  const result = await renameOrganization(session, claims.userId, claims.orgId, name);
  const changed = result.rows[0];
  if (!changed) {
    res.sendStatus(404);
    return;
  }
  res.json(changed);
});

app.use(st.errorHandler);
```

Here `parseName` validates the request body and returns a string or `null`. To share registration across Express routes, use `st.lazyAuth((req, res, session) => …)`. Send an error response to stop the request. Otherwise the adapter calls `next()`.

## Keep the handler within one trip

- Validate inputs before scheduling database work. Register common [context guards](./auth-and-middleware.md) once. A lazy guard alone cannot protect an external effect or a handler that returns private data from a cache.
- Start independent reads on the same session before awaiting results. For a dependent lookup, use a join or subquery. For a conditional write, express the condition in SQL and check `RETURNING`. See [how to organize reads and writes](./eliminating-waterfalls.md).
- With `eagerAuth`, use `load` for independent reads needed by the external action and `onVerified` to save the authorized result on the request. If the external result must be written back, [budget the second trip](./auth-and-middleware.md#persist-an-external-result). The middleware accepts `followUpBudget` and `retainGuardsForFollowUp`.
- Await all protected work before sending the response. Hono and itty-router await managed cleanup in `finally`. Express attempts cleanup once on response `close`. Log cleanup failures inside your `close` callback if you need to observe them after the response closes.

## Failures and telemetry

Each factory infers its session type from `createSession`. The factory can return the session itself or `{ session, close }`, synchronously or in a promise. Use the same toolkit instance for binding and lookup. The adapters have no runtime imports of the router libraries.

Install `st.errorHandler` as shown above. A denied direct query raises `GuardRejectedError`. For `session.readWithGuards` or `session.mutate`, call `session.unwrap(outcome)` to use the same [HTTP status mapping](./auth-and-middleware.md#http-status-codes). Set `mapGuardFailure` to customize the response, including which guard names are safe to expose. Standalone handler factories are `singleTripHonoErrorHandler`, `singleTripIttyErrorHandler` and `singleTripExpressErrorHandler`.

By default, the adapters set `x-singletrip-rtt` and append a `singletrip` entry to `server-timing`. Express records the count when response headers are written. Set `telemetryHeaders: false` to disable these headers. Test allowed, denied and missing-row paths. Expect zero database trips for invalid credentials rejected locally and one for a database guard denial. Use [`session.inspectPlan()`](./debugging-and-sourcemaps.md#inspect-a-request) after the calls settle to diagnose unexpected counts.
