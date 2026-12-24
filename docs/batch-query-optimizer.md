# Batch & CTE Query Optimizer

Because PostgreSQL plans each CTE arm inside a `WITH` envelope in isolation (`0` Multi-Query Optimization across sibling CTEs), `singletrip` runs a fast (`< 10 µs`), zero-dependency 4-pass batch optimizer across `SingleTripCoordinator`, `singletrip/pg`, and `singletrip/drizzle`.

---

## The Four Optimizer Passes

### Pass 1: Exact Statement & Parameter Deduplication (`deduplicatePendingReads`)

- **Layer:** `singletrip` (`buildQueryFingerprint`, `normalizeSqlForFingerprint`, `hasVolatileSqlFunction`, `deduplicatePendingReads`).
- **Behavior:** Collapses concurrent reads (and repeated reads inside `@fused` / `"use singletrip"` plans prior to mutations) that share identical normalized SQL, bind parameters, and result mode into **1 physical SQL execution**, fanning decoded results out to every caller.
- **Safety:** Never deduplicates queries containing volatile SQL functions (`random()`, `gen_random_uuid()`, `uuid_generate_v4()`, `nextval()`, `clock_timestamp()`, `txid_current()`, etc.).
- **Single-Query Unwrapping:** When `N` identical queries collapse to `1` physical item, `PostgresConnector` executes a plain direct `SELECT` without wrapping it in a JSON envelope.

**Before Pass 1 (3 services querying the same organization in `Promise.all` -> 3-arm JSON envelope scanning `"organizations"` 3 times):**

```sql
SELECT
  COALESCE(to_json(ARRAY(... FROM (SELECT "id", "name", "credits" FROM "organizations" WHERE "id" = $1) AS "_st_q0")), '[]'::json) AS "r0",
  COALESCE(to_json(ARRAY(... FROM (SELECT "id", "name", "credits" FROM "organizations" WHERE "id" = $2) AS "_st_q1")), '[]'::json) AS "r1",
  COALESCE(to_json(ARRAY(... FROM (SELECT "id", "name", "credits" FROM "organizations" WHERE "id" = $3) AS "_st_q2")), '[]'::json) AS "r2"
-- params: [orgId, orgId, orgId]
```

**After Pass 1 (`1` unwrapped plain SQL query, `0` JSON envelope overhead, `2` deduplicated scans):**

```sql
SELECT "id", "name", "credits" FROM "organizations" WHERE "id" = $1
-- params: [orgId]
```

---

### Pass 2: Guard-from-Read 1-Row CTE Reuse (`planReadEnvelopeGuardReuse`)

- **Layer:** `singletrip/pg` (`parseSimplePgSelect`, `planReadEnvelopeGuardReuse`).
- **Behavior:** When a batch (such as `session.readWithGuards(...)`) contains both a 1-row PK/`LIMIT 1` read (`SELECT "id", "email", "role" FROM "members" WHERE "id" = $1 LIMIT 1`) and a guard filtering the exact same table and PK value (`WHERE "id" = $1 AND "role" = $2`), `compilePgReadEnvelope` hoists the read into `WITH "_st_shared_r*"` and evaluates the guard directly over that 1-row CTE—eliminating the duplicate B-tree index probe on `"members"`.

**Before Pass 2 (`2` separate B-tree index scans on `"members"` in `EXPLAIN ANALYZE`):**

```sql
SELECT
  -- r0 (auth guard): Index Scan #1 on members_pkey
  COALESCE(to_json(ARRAY(
    ... FROM (SELECT 1 FROM "members" WHERE "id" = $1 AND "role" = $2) AS "_st_q0"
  )), '[]'::json) AS "r0",
  -- r1 (viewer read): Index Scan #2 on members_pkey
  COALESCE(to_json(ARRAY(
    ... FROM (SELECT "id", "email", "role" FROM "members" WHERE "id" = $3 LIMIT 1) AS "_st_q1"
  )), '[]'::json) AS "r1"
-- params: [actorId, "admin", actorId]
```

**After Pass 2 (`1` B-tree index scan on `"members"` shared by both the data projection and the residual `"role" = $2` guard):**

```sql
WITH "_st_shared_r1" AS (
  SELECT "id", "email", "role" FROM "members" WHERE "id" = $1 LIMIT 1
)
SELECT
  -- r0 (auth guard): evaluates residual predicate in-memory over the 1-row CTE!
  COALESCE(to_json(ARRAY(
    ... FROM (SELECT 1 FROM "_st_shared_r1" WHERE "_st_shared_r1"."role" = $2) AS "_st_q0"
  )), '[]'::json) AS "r0",
  -- r1 (viewer read): reads directly from "_st_shared_r1"
  COALESCE(to_json(ARRAY(
    ... FROM "_st_shared_r1" AS "_st_q1"
  )), '[]'::json) AS "r1"
-- params: [actorId, "admin"]
```

---

### Pass 3: Schema-Aware PK Coalescing & Projection Merging (`planPkPointLookupCoalescing`)

- **Layer:** `singletrip/pg` (consuming generic `TableOptimizerMetadata` / `SchemaMetadataProvider` from `singletrip` core—populated via `introspectPgSchemaMetadata(pool)` for raw `pg` / Kysely / Knex, a custom `SchemaMetadataProvider`, or `DrizzleSchemaMetadataProvider` in `singletrip/drizzle`).
- **Behavior:** Automatically acts like a zero-boilerplate `DataLoader` even when callers write direct `SELECT` queries without a `CoalescingRepository`:
  - Merges concurrent single-table PK point-lookups (`WHERE "id" = $1`, `WHERE "id" = $2`)—even across heterogeneous callers (e.g. a Kysely object-mode query alongside a raw `pg` or Drizzle query!) and different column subsets (`{ id, name }` vs `{ id, credits, revenue_cents }`)—into **one `SELECT <union_cols> FROM "T" WHERE "T"."id" = ANY($1)`** scan and demultiplexes each caller's requested columns in memory.

**Before Pass 3 (Kysely requesting `(id, name)` for `orgAlpha` + raw `pg` requesting `(id, credits)` for `orgBeta`):**

```sql
SELECT
  COALESCE(to_json(ARRAY(
    ... FROM (select "id", "name" from "organizations" where "id" = $1) AS "_st_q0"
  )), '[]'::json) AS "r0",
  COALESCE(to_json(ARRAY(
    ... FROM (SELECT "id", "credits" FROM "organizations" WHERE "id" = $2) AS "_st_q1"
  )), '[]'::json) AS "r1"
-- params: [orgAlphaId, orgBetaId]
```

**After Pass 3 (`1` unioned `= ANY($1)` PK index scan; each caller receives only its own projected columns and row format):**

```sql
SELECT "id", "name", "credits"
FROM "organizations"
WHERE "organizations"."id" = ANY($1)
-- params: [[orgAlphaId, orgBetaId]]
```

---

### Pass 4: Cross-CTE Composite-Key & Tenant Predicate Pushdown (`propagateCompositeKeyPredicates`)

- **Layer:** `singletrip/pg` (consuming generic `TableOptimizerMetadata.compositeForeignKeys`).
- **Behavior:** PostgreSQL's `EquivalenceClass` engine cannot propagate predicates across `(SELECT "id" FROM "_st_r0" LIMIT 1)` CTE subqueries, breaking declarative partition pruning (`PARTITION BY HASH (org_id)`) and leading-column composite index scans (`(org_id, deal_id)`).
- When `TableOptimizerMetadata.compositeForeignKeys` declares a composite FK (discovered automatically from `pg_catalog` via `introspectPgSchemaMetadata(pool)`, provided via a custom `SchemaMetadataProvider`, or extracted via `DrizzleSchemaMetadataProvider`), `compilePgFusePlan` propagates provably implied parent equalities (`AND "partitioned_deal_events"."org_id" = $k`) into downstream CTE `WHERE` clauses—restoring partition pruning (`1` partition scanned instead of all `N`).

**Before Pass 4 (`EXPLAIN ANALYZE` scans all `4` hash partitions of `"partitioned_deal_events"` because `org_id` is hidden behind `"_st_r0"`):**

```sql
WITH
  "_st_r0" AS (
    SELECT "id", "org_id", "title"
    FROM "deals"
    WHERE "deals"."org_id" = $1 AND "deals"."id" = $2
    LIMIT 1
  ),
  "_st_r1" AS (
    -- Missing "org_id" predicate: Postgres Append node must scan p0, p1, p2, AND p3!
    SELECT "id", "org_id", "deal_id", "event_type"
    FROM "partitioned_deal_events"
    WHERE "partitioned_deal_events"."deal_id" = (SELECT "_st_r0"."id" FROM "_st_r0" LIMIT 1)
  )
SELECT true AS "ok", '[]'::json AS "guards", ...
-- params: [orgId, dealId]
```

**After Pass 4 (Composite FK `(org_id, deal_id) -> deals(org_id, id)` propagates `"org_id" = $3`, pruning `3` of `4` hash partitions and seeking `(org_id, deal_id)` B-tree index):**

```sql
WITH
  "_st_r0" AS (
    SELECT "id", "org_id", "title"
    FROM "deals"
    WHERE "deals"."org_id" = $1 AND "deals"."id" = $2
    LIMIT 1
  ),
  "_st_r1" AS (
    -- Propagated tenant/partition key: EXPLAIN ANALYZE scans ONLY 1 hash partition!
    SELECT "id", "org_id", "deal_id", "event_type"
    FROM "partitioned_deal_events"
    WHERE "partitioned_deal_events"."deal_id" = (SELECT "_st_r0"."id" FROM "_st_r0" LIMIT 1)
      AND "partitioned_deal_events"."org_id" = $3
  )
SELECT true AS "ok", '[]'::json AS "guards", ...
-- params: [orgId, dealId, orgId]
```

---

## Guardrails: Where `singletrip` Defers to PostgreSQL `pg_statistic`

1. **No Intra-Query `JOIN` Reordering or Index Hints:** Static schema metadata lacks value histograms, Most-Common-Values skew, and table cardinality (`pg_statistic`). Single-query join order and index selection remain 100% owned by PostgreSQL's cost-based planner.
2. **No Unbounded Multi-Row CTE Materialization:** Because PostgreSQL materializes CTEs referenced `2+` times into unindexed Tuplestores, Pass 2 only shares reads bounded to `<= 1` row (PK equality or `LIMIT 1`).

---

## Configuration, `SchemaMetadataProvider`, & `pg_catalog` Introspection

Every optimizer pass is **100% ORM-agnostic**. `SessionOptions.schemaMetadata` (and `session.registerSchema(...)`) accepts either a plain `Record<string, TableOptimizerMetadata>` or any object implementing the generic `SchemaMetadataProvider` interface (`extractSchemaMetadata()`):

- **Raw `pg`, Kysely, Knex (`singletrip/pg`):** Call `await introspectPgSchemaMetadata(pool)` **once at startup** to load all primary keys, columns, unique constraints, and composite foreign keys straight from PostgreSQL's `pg_catalog`.
- **Custom ORMs / Codegen (`singletrip`):** Implement `SchemaMetadataProvider` and pass it to `sessionOptions.schemaMetadata` or `session.registerSchema(provider)`.
- **Drizzle (`singletrip/drizzle`):** `DrizzleSchemaMetadataProvider` implements `SchemaMetadataProvider` and is registered automatically when `{ schema }` is passed to `withDrizzle` / `createDrizzlePgSession`.

```ts
import {
  adaptNodePgPool,
  createPgSession,
  introspectPgSchemaMetadata,
} from "singletrip/pg";

// One-time startup introspection (zero Drizzle needed!)
const schemaMetadata = await introspectPgSchemaMetadata(adaptNodePgPool(pool));

const pgSession = createPgSession({
  client: adaptNodePgPool(pool),
  sessionOptions: {
    schemaMetadata,
    optimizer: {
      deduplicateExactReads: true, // Pass 1
      reusePkReadsForGuards: true, // Pass 2
      coalescePkPointLookups: true, // Pass 3
      propagateCompositeKeyPredicates: true, // Pass 4
    },
  },
});
```

`session.metrics()` reports `statementsExecuted` (physical SQL statements executed), `logicalStatements` (total queries issued by application code), and `deduplicatedStatements` (physical scans saved), which HTTP adapters surface in `Server-Timing` (`singletrip;desc="1 RTT (1 stmts, 0 coalesced, 2 deduped)"`).
