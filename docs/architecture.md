# Architecture & Read Fusion

`singletrip` is organized as a **6-layer ORM-agnostic directed acyclic graph** enforced mechanically by `scripts/quality/check-architecture.mjs`:

1. **Layer 1 — Core (`singletrip` -> `src/core/`)**
   - 100% ORM-agnostic, database-agnostic, and platform-agnostic.
   - Owns `SingleTripCoordinator`, `KeyCoalescer`, `CoalescingRepository`, `SingleTripSession`, `SchemaMetadataProvider`, Pass 1 exact read deduplication (`deduplicatePendingReads`), `fused` / `executeCompiledFusePlan` / `fuseGuard` / symbolic `CteColumnToken` proxies, `normalizeQuerySource` (accepting `{ sql, params }`, `.toSQL()`, or `.compile()`), `generateUuidV7`, `unwrapGuardedOutcome`, `defaultGuardFailureMapper`, and typed guardrail errors (`GuardRejectedError`, `RoundTripBudgetExceededError`, `InteractiveTransactionForbiddenError`, `UnsupportedCapabilityError`, `UnfusableBarrierError`, `UntransformedFuseError`).
2. **Layer 2 — Driver Connectors (`singletrip/pg` -> `src/connectors/pg/`)**
   - Pure `node-postgres` (`pg`) engine (`PostgresConnector`, `SingleTripPgClient`, `createPgSession`, `openPgPoolSession`, `withPgPoolSession`, `adaptNodePgPool`, `pgSql`, `PgRawStepFactory`, `compilePgFusePlan`, `injectPgWriteGuardPredicate`, `camelToSnakeCase`, `introspectPgSchemaMetadata`, and Passes 2–4 of the Batch & CTE Query Optimizer).
   - Zero Drizzle or Cloudflare/Hyperdrive dependencies (`orm-boundary`, `orm-leak`, and `platform-leak` enforce this).
3. **Layer 3 — First-Party ORM Layers (`singletrip/drizzle` -> `src/orm/drizzle/`)**
   - Built on official `drizzle-orm/node-postgres` (`drizzle({ client })`) over `SingleTripPgClient` (`withDrizzle`, `createDrizzlePgSession`, `openDrizzlePgPoolSession`, `withDrizzlePgPoolSession`, `DrizzleTableRepository`, `DrizzleSchemaMetadataProvider`, `primaryUuidV7`, `PgMutationStepFactory`).
   - Zero private Drizzle `PgSession` subclassing.
4. **Layer 4 — First-Party Platform Layers (`singletrip/cloudflare` -> `src/platforms/cloudflare/`)**
   - ORM-agnostic Cloudflare Workers + Hyperdrive integration (`openHyperdriveSession`, `withHyperdriveSession`) built on `singletrip/pg` (`poolMax: 1`). Compose with `withDrizzle(...)` when using Drizzle.
5. **Layer 5 — HTTP Router Toolkits (`singletrip/hono`, `singletrip/itty`, `singletrip/express` -> `src/http/`)**
   - Structurally typed, zero-dependency HTTP adapters compatible with raw `pg`, Kysely, or Drizzle sessions.
6. **Layer 6 — Build-Time Cross-`await` Compiler (`singletrip/compiler` & `singletrip/register` -> `src/compiler/`)**
   - Build-time TypeScript AST transform (`transformSingleTripFused`), zero-dependency bundler plugins (`singleTripVitePlugin`, `singleTripEsbuildPlugin`, `singleTripRollupPlugin`), and zero-bundler `node --import singletrip/register` loader hook. Runtime layers never import `src/compiler/` (`compiler-boundary`).

---

## Driver-Level Query Interception (`SingleTripPgClient`)

Every ORM and SQL builder on `node-postgres` funnels through `client.query(...)` or `pool.connect() -> client.query(...)`. `SingleTripPgClient` classifies each statement via `classifyPgStatement` (after stripping SQL comments and literals with `stripPgCommentsAndLiterals` and summarizing labels with `summarizePgLabel`):

- **Transaction Control (`BEGIN`, `START TRANSACTION`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`):** Immediately rejected with `InteractiveTransactionForbiddenError` (`0` wire queries), blocking `drizzleDb.transaction()`, `kysely.transaction()`, and manual `BEGIN` calls alike.
- **Reads (`SELECT`, read-only `WITH ... SELECT`):** Enqueued into `SingleTripCoordinator` and flushed together at the microtask quiescence boundary via `compilePgReadEnvelope`. `SingleTripPgClient.asPgPool()` tracks active `connect()` leases on `SingleTripCoordinator` (`beginClientLease`) alongside an 8-tick microtask quiescence window (`< 1 µs`), ensuring cold Kysely driver initialization, Drizzle `QueryPromise` unwrapping, `CoalescingRepository` / `DrizzleTableRepository` (`KeyCoalescer`) batches, and raw `pg` queries issued in the same `Promise.all` always coalesce into **1 wire round trip**.
- **Direct Writes (`INSERT`, `UPDATE`, `DELETE`):** Blocked if unverified context guards exist on the session (preventing accidental auth bypasses); otherwise executed in `1 RTT` against the session budget.

---

## Dual Object-Mode & Array-Mode JSON Read Envelopes

When `2..N` reads execute in the same tick, `compilePgReadEnvelope` (using `offsetPgParameters` and `stripTrailingSemicolon`) fuses heterogeneous callers—even a Kysely object-mode query alongside a Drizzle `rowMode: "array"` query—into **1 SQL statement**:

- **Array-Mode Callers (`rowMode: "array"`, used by official `drizzle-orm/node-postgres`):**
  Projects `json_each(row_to_json("_st_q0"))` into positional JSON arrays. Because `row_to_json` emits PostgreSQL `json` (not `jsonb`), duplicate column names in joins (`"deals"."id"`, `"members"."id"`) stay distinct in exact attribute order, while official Drizzle runs its own `mapResultRow` and `mapRelationalRow` decoders.
- **Object-Mode Callers (`rowMode: undefined`, used by Kysely, Knex, raw `pg`):**
  Projects `json_object_agg(e.key, ...)` per row into `{ rows: Record<string, unknown>[], rowCount }`.
- **64-Bit Integer Precision Protection:** Numbers exceeding 15 digits (`> 2^53` `bigint`s) are automatically emitted as JSON strings inside PostgreSQL before `JSON.parse` runs in JavaScript, preserving full 64-bit precision without needing ORM schema metadata at the `pg` layer.

### Example: Heterogeneous Kysely + Drizzle Concurrent Read Fusion (`1 RTT`)

**Application Code (`Promise.all` across Kysely + Drizzle on the same `pg` session):**

```ts
const [kyselyOrg, drizzleDeals] = await Promise.all([
  // Object-mode caller (Kysely / raw pg)
  kysely
    .selectFrom("organizations")
    .select(["id", "name", "revenue_cents"])
    .where("id", "=", orgId)
    .executeTakeFirst(),

  // Array-mode caller (official drizzle-orm/node-postgres)
  session.db
    .select({ id: deals.id, title: deals.title })
    .from(deals)
    .where(eq(deals.orgId, orgId)),
]);
```

**Actual Generated PostgreSQL Statement (`params: [orgId, orgId]`):**

```sql
SELECT
  -- r0: Object-mode JSON array of row objects for Kysely / raw pg
  COALESCE(to_json(ARRAY(
    SELECT COALESCE((
      SELECT json_object_agg(
        e.key,
        CASE
          WHEN json_typeof(e.value) = 'number' AND length(e.value::text) > 15
          THEN to_json(e.value #>> '{}')
          ELSE e.value
        END
      )
      FROM json_each(row_to_json("_st_q0")) AS e
    ), '{}'::json)
    FROM (
      select "id", "name", "revenue_cents" from "organizations" where "id" = $1
    ) AS "_st_q0"
  )), '[]'::json) AS "r0",

  -- r1: Positional JSON array of column arrays for official Drizzle decoders
  COALESCE(to_json(ARRAY(
    SELECT COALESCE((
      SELECT json_agg(
        CASE
          WHEN json_typeof(e.value) = 'number' AND length(e.value::text) > 15
          THEN to_json(e.value #>> '{}')
          ELSE e.value
        END
      )
      FROM json_each(row_to_json("_st_q1")) AS e
    ), '[]'::json)
    FROM (
      select "id", "title" from "deals" where "deals"."org_id" = $2
    ) AS "_st_q1"
  )), '[]'::json) AS "r1"
```

For practical guidance on refactoring sequential `READ -> CHECK (JS) -> READ / WRITE` code into 1-RTT fused reads and SQL guards, see [Eliminating `READ -> CHECK -> READ / WRITE` Waterfalls](./eliminating-waterfalls.md), [Cross-`await` Query Fusion (`@fused`)](./cross-await-fusion.md), and [Batch & CTE Query Optimizer](./batch-query-optimizer.md).
