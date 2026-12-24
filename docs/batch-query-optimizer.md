# Batch & CTE Query Optimizer

Four passes can reduce duplicate work within a batch. The examples below show the relevant SQL shape with result framing abbreviated. Use a recorder to count driver calls and `EXPLAIN (ANALYZE, BUFFERS)` on a disposable database to check actual scans.

---

### How to verify a rewrite

`tests/fixtures/compare-optimizer-pass.ts` runs the same fixture with plain `pg` and with a selected pass disabled and enabled. `tests/integration/optimizer-guard-equivalence.test.ts` checks returned data, persisted state, dispatch counts and evidence of the rewrite for all four passes. Its guard cases exercise every comparison operator through transformed methods and PostgreSQL, including boolean, null, membership and missing-row cases.

## The Four Optimizer Passes

### Pass 1: AST-Canonical & Lexical Statement Deduplication (`deduplicatePendingReads`)

- **Layers:** `singletrip` (`deduplicatePendingReads`, `computeReadItemDedupKey`, `adaptCanonicalAstRows`, `buildQueryFingerprint`, `normalizeSqlForFingerprint`, `serializeParamValue`, `hasVolatileSqlFunction`) + generic `DatabaseConnector.canonicalizeRead` implemented in `singletrip/pg` (`canonicalizePgReadPayload`).
- **Two-Tier Semantic + Lexical Matching:**
  1. **Dialect AST Canonicalization (`canonicalizePgReadPayload` via `parseSimplePgSelect`):** Resolves `$k` parameter slots onto each `WHERE` conjunct, sorts commutative `AND` predicates, normalizes `IN ($1, $2)` and `= ANY($1)` into sorted deduplicated sets, normalizes parameterized `LIMIT $k (=1)` (Drizzle `.findFirst()`) and `LIMIT 1` (Kysely / raw `pg`), resolves table aliases, and remaps column projection order, `AS` aliases, and `"array"` <-> `"object"` row shapes per caller via `adaptCanonicalAstRows`.
  2. **Lexical Fallback (`buildQueryFingerprint`):** When a query uses complex `JOIN`, `GROUP BY`, `HAVING`, `ORDER BY`, or expressions outside `parseSimplePgSelect`, Pass 1 falls back to comment-stripped, literal-preserving normalized SQL + typed parameter fingerprinting.
- **Safety:** The PostgreSQL fingerprint hook excludes known volatile or side-effecting calls (`random()`, `gen_random_uuid()`, `nextval()`, `clock_timestamp()`, `txid_current()`, `pg_advisory_lock()`, `pg_notify()`, `set_config()`, etc.).
- **Single-Query Unwrapping:** When `N` semantically equivalent queries collapse to `1` physical item, `PostgresConnector` executes a plain direct `SELECT` without wrapping it in a JSON envelope.

The optimizer only canonicalizes a parameterized `IN` list when every element is a valid placeholder. Mixed literals, casts, qualified table names (including `public`), repeated projected columns and constant projections such as `SELECT 1` and `SELECT true` keep their distinct SQL. The lexical fallback can still share identical safe SQL. Other schemas may shadow `public` in `search_path`. Custom volatile functions can be unknown to the built-in list. Disable `deduplicateExactReads` for those requests.

The connector owns both `canonicalizeRead` and `fingerprintReadSql`. A thrown hook rejects the pending batch without recording a trip. A direct, enveloped or primary-key-coalesced result uses each proxied caller's text parser after column remapping.

**Before Pass 1 (Drizzle, Kysely, and raw `pg` issuing 3 syntactically different but semantically identical queries in `Promise.all`):**

```sql
-- Caller 1 (Drizzle .findFirst(), array-mode, parameterized LIMIT $3 = 1):
select "members"."id", "members"."email" from "members"
where ("members"."org_id" = $1 and "members"."role" = $2) limit $3
-- params: [orgId, "admin", 1]

-- Caller 2 (Kysely, object-mode, reordered WHERE clauses + literal LIMIT 1):
select "id", "email" from "members"
where "role" = $1 and "org_id" = $2 limit 1
-- params: ["admin", orgId]

-- Caller 3 (Raw pg, table alias + reversed columns + AS alias):
SELECT m.email AS member_email, m.id FROM members AS m
WHERE (m.org_id = $1 AND m.role = $2) LIMIT 1;
-- params: [orgId, "admin"]
```

**After Pass 1 (`1` physical SQL execution; `adaptCanonicalAstRows` remaps column order, `"member_email"` alias, and array/object row shapes per caller):**

```sql
select "members"."id", "members"."email" from "members"
where ("members"."org_id" = $1 and "members"."role" = $2) limit $3
-- Executed ONCE inside 1 RTT; 2 redundant index scans eliminated!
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
2. **Bounded guard reuse.** Pass 2 shares only reads bounded to one row. The planner skips guard reuse entirely for batches without guards. The typed result envelope still materializes its inputs. Each batched proxy read returns one metadata header followed by adjacent PostgreSQL records. Parser selection stays local to each caller after result routing. Keep result sets small.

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

`session.metrics()` reports planned physical statements (`statementsExecuted`), logical calls (`logicalStatements`) and work removed (`deduplicatedStatements`). The connector reports primary-key savings through `reportSavings`. Multiple physical statements can share one trip. Query plans determine actual scan counts. HTTP adapters expose the counters via `Server-Timing`.
