# SingleTrip documentation

Start with the [PostgreSQL quickstart](../README.md#getting-started). Then follow [Eliminating waterfalls at runtime](./eliminating-waterfalls.md) to turn a four-call page load into one round trip while keeping the queries in separate repositories.

## Plan a request

1. **Identify the inputs you already have.** Validate them before sending SQL. [Share one session](./eliminating-waterfalls.md#organize-a-request) across the request and [register access checks](./auth-and-middleware.md) before starting database work.
2. **Group independent reads.** [Start them together](./eliminating-waterfalls.md#start-independent-reads-together). Let SQL [follow relationships](./eliminating-waterfalls.md#dependent-lookups) and [fetch sets of keys](./eliminating-waterfalls.md#batch-repeated-lookups-by-key).
3. **Choose the write that matches the business rule.** Use [a conditional update with `RETURNING`](./eliminating-waterfalls.md#put-the-condition-and-result-on-the-write) for a single change. For several changes, [choose a write plan](./mutations-and-guarded-ctes.md) and [generate related IDs up front](./client-side-ids.md).
4. **Account for decisions outside SQL.** [Verify access before an external action](./auth-and-middleware.md#external-actions). Budget [a second trip](./eliminating-waterfalls.md#when-another-trip-is-necessary) when the application needs a decision or a fresh snapshot first.
5. **Verify the outcome.** [Inspect the request](./debugging-and-sourcemaps.md#inspect-a-request), count driver calls and check the returned and stored data on both success and denial.

For an existing endpoint, the [`singletrip-refactor` skill](./api.md#agent-skills) guides a coding agent through the same review and checks the results before and after the change.

## Connect your application

| I use                        | Start here                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| Node.js and PostgreSQL       | [Create a session over a shared pool](./api.md#postgresql)                                               |
| Kysely or Drizzle            | [Use the session's pool with Kysely](./api.md#kysely-and-raw-sql) or [connect Drizzle](./api.md#drizzle) |
| Hono, itty-router or Express | [Create and close sessions in HTTP middleware](./http-frameworks.md)                                     |
| Cloudflare Workers           | [Manage a Hyperdrive session per invocation](./cloudflare-hyperdrive.md)                                 |

## Check behavior and performance

- [The session contract](./semantic-contract.md) explains what the runtime batches, what needs an explicit choice and which behavior applications can rely on.
- [The API reference](./api.md) lists session methods, options and package entrypoints.
- [Troubleshooting](./debugging-and-sourcemaps.md) covers refusals, extra trips, guard outcomes and diagnostics.
- [Benchmarking](./benchmarking.md) compares latency, pool contention and result sizes. [The optimizer guide](./batch-query-optimizer.md) explains how to check for duplicate work inside one trip.

## Advanced topics

The [experimental `@fused` compiler](./cross-await-fusion.md) can preserve supported sequential calls when a later query depends on an earlier result. The runtime examples above need no compiler setup.

For contributors, [trace a request through the source](./architecture.md#following-a-request) and [review module responsibilities](./complexity-audit.md) before changing how requests run.
