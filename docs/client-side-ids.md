# Client-Side UUIDv7 Identifiers

## Policy: Generate Entity IDs on the Client with UUIDv7

In `singletrip`, **application tables should always use client-generated UUIDv7 primary keys** rather than database `SERIAL` / `IDENTITY` sequences or random `UUIDv4` (`gen_random_uuid()`).

### 1. Eliminates Parent -> Child Round-Trip Waterfalls

With database-generated IDs (`SERIAL` or DB-side `DEFAULT gen_random_uuid()`), inserting a parent record (`deals`) and its dependent rows (`deal_items`, `audit_logs`) forces you to either wait for `RETURNING id` in a preliminary round trip or couple complex CTE `SELECT` pipes.

Generating `const dealId = generateUuidV7()` in JavaScript lets you assemble parent, child, join-table, and audit-log insert steps cleanly in memory and commit them all in **1 round trip**.

### 2. Preserves PostgreSQL B-Tree Locality (Unlike UUIDv4)

Random `UUIDv4` values scatter inserts uniformly across the entire keyspace, causing:

- Frequent B-Tree leaf page splits and index fragmentation.
- Shared-buffer cache thrashing once indexes exceed RAM.
- Amplified WAL write volume on cloud/networked NVMe storage (such as PlanetScale Postgres).

**UUIDv7 (RFC 9562)** places a **48-bit Unix millisecond timestamp** in the most significant bits, followed by a **12-bit monotonic sub-millisecond counter** and **62 CSPRNG random bits**:

- Appends monotonically to the right edge of PostgreSQL B-Tree indexes like `BIGSERIAL`.
- Sorts chronologically (`id1 < id2`) even when thousands of IDs are generated within the same millisecond on the same Worker isolate.
- Requires **zero database coordination** across distributed Cloudflare Worker isolates.

---

## Using `primaryUuidV7` and `generateUuidV7`

- `generateUuidV7()` is exported from core `singletrip` (zero ORM dependency—works with raw `pg`, Kysely, or Drizzle).
- `primaryUuidV7()` is exported from `singletrip/drizzle` as a convenience Drizzle `pgTable` column helper.

### Automatic Drizzle Schema Default (`primaryUuidV7`)

Use `primaryUuidV7()` from `singletrip/drizzle` on Drizzle table definitions. When `id` is omitted in `.values(...)`, `PgInsertStepBuilder` automatically runs `$defaultFn` on the Worker before compiling SQL:

```ts
import { pgTable, text } from "drizzle-orm/pg-core";
import { primaryUuidV7 } from "singletrip/drizzle";

export const projects = pgTable("projects", {
  id: primaryUuidV7(), // defaults to column name "id"
  name: text("name").notNull(),
});
```

Use `primaryUuidV7("pk")` in place of `primaryUuidV7()` when the physical column is named `pk`. Declare one primary key per table.

In a transformed method, the compiler memoizes recognized `generateUuidV7()` calls across capture and replay. Each nested invocation has a separate scope, including IDs allocated before the first database call. The PostgreSQL regression suite compares the returned UUID with `RETURNING` and a separate read of the inserted row.

### Explicit Pre-Allocation (`generateUuidV7`)

When multiple steps in `session.mutate()` reference the newly created entity's ID, call `generateUuidV7()` upfront:

```ts
import { generateUuidV7 } from "singletrip";

const dealId = generateUuidV7();

await session.mutate({
  steps: {
    deal: session.step.insert(deals).values({
      id: dealId,
      orgId,
      title: "Annual Contract",
      amountCents: 120_000,
    }),
    lineItems: session.step.insert(dealLineItems).values([
      { id: generateUuidV7(), dealId, sku: "SEAT-PRO", quantity: 25 },
      { id: generateUuidV7(), dealId, sku: "ONBOARDING", quantity: 1 },
    ]),
    audit: session.step.insert(auditLogs).values({
      id: generateUuidV7(),
      orgId,
      targetId: dealId,
      action: "deal.created",
    }),
  },
});
```
