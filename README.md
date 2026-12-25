# singletrip

**Batch independent PostgreSQL reads in one network round trip.**

The trip to the database can take longer than the query itself. Suppose an API endpoint loads an organization and counts its deals. If each query takes 1 ms and a network round trip takes 40 ms, two sequential calls spend **2 ms running SQL and 80 ms waiting on the network**.

SingleTrip lets you keep those queries in separate repositories. Start them together on the same request session and SingleTrip sends one SQL statement over one connection. Each caller gets its own result.

## Getting started

```sh
npm install singletrip
```

SingleTrip is an ES module and includes the PostgreSQL driver (`pg`). Use Node.js 22.15 or later on the 22.x line, or Node.js 23.5 or later.

### Run two queries in one trip

Reuse a connection pool across requests and create one session per request. This example uses the standard `pg` connection settings. Both reads already have the organization ID, so neither needs to wait for the other.

```ts
import pg from "pg";
import { adaptNodePgPool, createPgSession } from "singletrip/pg";

const pool = new pg.Pool(); // Reuse across requests in a Node server.

export async function summary(orgId: string) {
  const session = createPgSession({ client: adaptNodePgPool(pool) });
  const [org, deals] = await Promise.all([
    session.db.query<{ name: string }>("SELECT name FROM organizations WHERE id = $1", [
      orgId,
    ]),
    session.db.query<{ total: string }>(
      "SELECT count(*) AS total FROM deals WHERE org_id = $1",
      [orgId],
    ),
  ]);
  return {
    org: org.rows[0],
    total: deals.rows[0]?.total,
    trips: session.metrics().roundTripsUsed,
  };
}
```

With plain `pg`, the two calls inside `Promise.all` send separate SQL statements. SingleTrip combines them, so `trips` is `1` and you still get separate results in `org.rows` and `deals.rows`.

Batching works best for small reads when network latency accounts for much of the request time. For large results, [compare it with parallel queries and a single hand-written query](./docs/benchmarking.md).

## Choosing a query pattern

**Start with `session.db`.** The default budget is one database round trip per request session. If you await the first result before starting the second query, the first trip is already spent. SingleTrip raises `RoundTripBudgetExceededError` before sending an unbudgeted second query.

| What you want                            | What you do                                                                                                                                                                               |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Independent reads                        | Start ordinary queries together on the same session with [`Promise.all`](./docs/eliminating-waterfalls.md#start-independent-reads-together).                                              |
| Authentication                           | Register a [context guard](./docs/auth-and-middleware.md) with `session.addContextGuard(...)` before starting work.                                                                       |
| A single write                           | Issue a supported [ORM or SQL write](./docs/auth-and-middleware.md#write-only-endpoints) directly through the session.                                                                    |
| Atomic writes with preconditions         | Use [`session.mutate({ guards, steps })`](./docs/eliminating-waterfalls.md#guard-writes-with-sessionmutate) for a fixed set of checks and writes.                                         |
| Automatic batching of independent writes | Opt in with [`batchIndependentWrites: true`](./docs/mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes) and start eligible writes together.                           |
| Mixed reads and writes                   | Enable `batchIndependentWrites` and [`allowPreWriteSnapshotReads`](./docs/eliminating-waterfalls.md#read-the-pre-write-snapshot) only for independent reads of the old state.             |
| A query needs a previous result          | Use a [join or subquery](./docs/eliminating-waterfalls.md#dependent-lookups). To keep supported sequential `await` calls, consider experimental [`@fused`](./docs/cross-await-fusion.md). |
| An unavoidable additional trip           | Authorize just that work with [`session.withAdditionalBudget(1, reason, action)`](./docs/eliminating-waterfalls.md#when-another-trip-is-necessary).                                       |
| Understand what happened                 | Call [`session.inspectPlan()`](./docs/debugging-and-sourcemaps.md#inspect-a-request) after the calls settle.                                                                              |

See [how to organize a request across repositories](./docs/eliminating-waterfalls.md#organize-a-request) for worked examples.

## Guards and writes

Register a guard on the request session before starting database work. The registration costs zero trips. The next supported read or write checks access in the same SQL statement, even on a write-only endpoint.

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

A guard passes if it returns a row. A failed guard blocks the write and raises `GuardRejectedError`. Unsupported guarded SQL is refused before dispatch. Before a privileged external action, await `session.verifyContextGuards()` and check the outcome.

Direct writes normally dispatch separately. Only batch writes that can run in either order and commit together. Sibling reads see the pre-write snapshot and cannot authorize a write. Use `RETURNING` for changed values. For atomic work, use one SQL statement or a [guarded mutation plan](./docs/mutations-and-guarded-ctes.md). Interactive transactions are unsupported.

## Integrations

- **PostgreSQL and Kysely** — Use `singletrip/pg` for raw SQL or [connect Kysely to the session pool](./docs/api.md#kysely-and-raw-sql).
- **Drizzle** — Install `drizzle-orm@^0.45.0` and use [`singletrip/drizzle`](./docs/api.md#drizzle).
- **Cloudflare Workers** — Use [`singletrip/cloudflare` with Hyperdrive](./docs/cloudflare-hyperdrive.md) and enable `nodejs_compat`.
- **Hono, itty-router and Express** — [HTTP adapters](./docs/http-frameworks.md) manage the request session, guard errors and timing headers.

## Documentation

Browse the [guides by task](./docs/README.md) or go straight to a reference.

- [API reference](./docs/api.md), [session guarantees](./docs/semantic-contract.md) and [agent skills](./docs/api.md#agent-skills)
- [Authentication and middleware](./docs/auth-and-middleware.md), [guarded writes](./docs/mutations-and-guarded-ctes.md) and [client-generated IDs](./docs/client-side-ids.md)
- [Inspect a request](./docs/debugging-and-sourcemaps.md#inspect-a-request) and [understand query optimizations](./docs/batch-query-optimizer.md)

**Optional advanced feature.** The experimental [`@fused` compiler](./docs/cross-await-fusion.md) can translate supported sequential `await` calls and checks into one statement. Ordinary batching, guards and mutation plans work without it.

## Development

From a checkout with Docker running, install dependencies and run the quality suite.

```sh
npm ci
npm run quality
```

This runs static checks, verifies the packed package and tests against disposable PostgreSQL 16 databases. To try a local build, run `npm pack` here and pass the resulting `.tgz` path to `npm install` in your application.

See the [architecture guide](./docs/architecture.md), [complexity audit](./docs/complexity-audit.md) and [contributor instructions](https://github.com/dvarnai/singletrip/blob/main/AGENTS.md).
