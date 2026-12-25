# Cloudflare Workers and Hyperdrive

Use one session per Worker invocation. Give every repository in the request that session so its checks, reads and writes share the same one-trip budget. Hyperdrive provides the connection to PostgreSQL. SingleTrip groups eligible queries made by the application.

## Handle a request

Start with `withHyperdriveSession` for a standalone Worker. It creates a managed session, awaits your action and closes the pool in `finally`. Validate credentials before opening it.

This example imports the [`loadWorkspace` function](./auth-and-middleware.md#automatic-read-guards) from `workspace.ts`. It registers a membership guard and starts an organization lookup and a deal count together. The application's `verifyClaims` helper checks the token locally and returns `{ userId, orgId }` or `null`.

```ts
import { defaultGuardFailureMapper, GuardRejectedError } from "singletrip";
import { withHyperdriveSession } from "singletrip/cloudflare";
import { verifyClaims } from "./app.js";
import { loadWorkspace } from "./workspace.js";

type Env = { DATABASE: { connectionString: string } };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const claims = await verifyClaims(request.headers.get("authorization"));
    if (!claims) {
      return Response.json({ code: "unauthorized" }, { status: 401 });
    }

    try {
      return await withHyperdriveSession({
        binding: env.DATABASE,
        action: async (session) => {
          const data = await loadWorkspace(session, claims.userId, claims.orgId);
          return Response.json(data);
        },
      });
    } catch (error) {
      if (!(error instanceof GuardRejectedError)) throw error;
      const { code, status } = defaultGuardFailureMapper(error.failedGuards);
      return Response.json({ code }, { status });
    }
  },
};
```

An invalid token costs zero database trips. With valid claims the guard and both reads take **one trip**. A denied guard raises `GuardRejectedError`. Handle it at the request boundary with the [guard failure mapping](./auth-and-middleware.md#http-status-codes). The [Hono and itty-router adapters](./http-frameworks.md) include error handlers for this purpose.

## Configure the binding

In `wrangler.jsonc`, enable `nodejs_compat` for the PostgreSQL driver and asynchronous context. Add your Hyperdrive configuration ID and use the binding name expected by the Worker.

```jsonc
{
  "name": "my-api-worker",
  "compatibility_date": "2026-09-18",
  "compatibility_flags": ["nodejs_compat"],
  "hyperdrive": [
    {
      "binding": "DATABASE",
      "id": "<your-hyperdrive-config-id>",
    },
  ],
}
```

## Let a router manage the session

For an [HTTP adapter](./http-frameworks.md), return `openHyperdriveSession({ binding: env.DATABASE })` from `createSession`. The adapter receives `{ session, close }` and manages cleanup. Call `st.getSession` in each route. Opening a second session there bypasses the middleware's pending checks and starts a separate budget.

For Drizzle, wrap the managed session with `withDrizzle` and your application schema. This preserves the underlying session and its cleanup callback.

```ts
import { openHyperdriveSession } from "singletrip/cloudflare";
import { withDrizzle } from "singletrip/drizzle";

export function openAppSession(env: { DATABASE: { connectionString: string } }) {
  return withDrizzle(openHyperdriveSession({ binding: env.DATABASE }), { schema });
}
```

When manually managing an open session, await `managed.close?.()` in `finally`. Finish database work before the handler returns. Keep pools scoped to the invocation. In a long-lived Node.js process, [reuse a shared pool](../README.md#getting-started) and create fresh sessions over it.

## Plan database work around external calls

- For a write-only endpoint, register the check and issue a [supported direct write](./auth-and-middleware.md#write-only-endpoints). Read changed values from `RETURNING` to avoid a second lookup.
- For a private object in R2, verify pending guards before requesting the object. If a database lookup supplies the object key, include it in `verifyContextGuards({ load })` and check the outcome before using the key. These checks and reads can share one database trip.
- When a write needs an external service's result, [explicitly allow a second trip](./auth-and-middleware.md#persist-an-external-result). Recheck permissions on the final write when required. An external action and a PostgreSQL statement commit independently.

See [how to organize a request](./eliminating-waterfalls.md) for the general patterns. The default `maxRoundTrips: 1` rejects an unbudgeted second trip before dispatch.

## Verify the result

Check `session.metrics().roundTripsUsed` and [inspect the request](./debugging-and-sourcemaps.md#inspect-a-request) after the queries settle. The count covers database dispatches through the session. A call to R2 or another service adds its own latency.

`poolMax` defaults to `1`. A single batch needs one connection. Additional independent statements can queue. Increasing the pool size leaves the request budget unchanged. [Measure latency and pool contention](./benchmarking.md) with representative traffic, payloads and Worker placement before tuning pool limits.
