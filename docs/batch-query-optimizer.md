# Batch & CTE Query Optimizer

The runtime can share duplicate reads, reuse a qualifying read for a guard and merge primary-key lookups (passes 1–3). Compiled stages can also deduplicate reads. Pass 4 applies only to eligible reads in a unified plan, such as a stage produced by the [optional compiler](./cross-await-fusion.md). All four passes are optional. Keep the same [session semantics](./semantic-contract.md) when every pass is disabled.

The examples below show the relevant SQL shape with result framing abbreviated. Use a recorder to count driver calls and `EXPLAIN (ANALYZE, BUFFERS)` on a disposable database to check actual scans.

---

### How to verify a rewrite

Start with [`session.inspectPlan()`](./debugging-and-sourcemaps.md#inspect-a-request). Each attempt reports the logical operation indexes involved in `deduplication`, `guard-read-reuse`, `primary-key-coalescing` or `predicate-pushdown`. A reported rewrite describes the selected SQL, while PostgreSQL chooses the physical scan.

The seeded suite compares native `pg` with optimizer passes enabled and disabled on PostgreSQL 16. Twelve repeatable seeds vary projection order, result modes, aliases, parameter spelling, text keys, duplicate and missing keys, type parsers and guard outcomes. Run `npm test -- tests/integration/optimizer-seeded-equivalence.test.ts` with Docker. To replay a single seed add `-t seed=101`. The companion `optimizer-pushdown-equivalence.test.ts` covers nullable keys, partial uniqueness, aliases, writes and a positive pruning case.

`tests/fixtures/compare-optimizer-pass.ts` runs the same fixture with plain `pg` and with a selected pass disabled and enabled. `tests/integration/optimizer-guard-equivalence.test.ts` checks returned data, persisted state, dispatch counts and evidence of the rewrite for all four passes. Its guard cases exercise every comparison operator through transformed methods and PostgreSQL, including boolean, null, membership and missing-row cases.

## The Four Optimizer Passes

### Pass 1: AST-Canonical & Lexical Statement Deduplication (`deduplicatePendingReads`)

- **Layers:** `singletrip` (`deduplicatePendingReads`, `computeReadItemDedupKey`, `adaptCanonicalAstRows`, `buildQueryFingerprint`, `normalizeSqlForFingerprint`, `serializeParamValue`, `hasVolatileSqlFunction`) + generic `DatabaseConnector.canonicalizeRead` implemented in `singletrip/pg` (`canonicalizePgReadPayload`).
- **Two-Tier Semantic + Lexical Matching:**
  1. **Dialect AST Canonicalization (`canonicalizePgReadPayload` via `parseSimplePgSelect`):** Resolves `$k` parameter slots onto each `WHERE` conjunct, sorts commutative `AND` predicates, normalizes `IN ($1, $2)` and `= ANY($1)` into sorted deduplicated sets, normalizes parameterized `LIMIT $k (=1)` (Drizzle `.findFirst()`) and `LIMIT 1` (Kysely / raw `pg`), resolves table aliases, and remaps column projection order, `AS` aliases, and `"array"` <-> `"object"` row shapes per caller via `adaptCanonicalAstRows`.
  2. **Lexical Fallback (`buildQueryFingerprint`):** When a query uses complex `JOIN`, `GROUP BY`, `HAVING`, `ORDER BY`, or expressions outside `parseSimplePgSelect`, Pass 1 falls back to comment-stripped, literal-preserving normalized SQL + typed parameter fingerprinting.
- **Safety:** The PostgreSQL fingerprint hook excludes known volatile or side-effecting calls (`random()`, `gen_random_uuid()`, `nextval()`, `clock_timestamp()`, `txid_current()`, `pg_advisory_lock()`, `pg_notify()`, `set_config()`, etc.).
- **Single-query unwrapping.** When equivalent queries collapse to one physical read and there are no pending context guards, `PostgresConnector` can use a plain driver query. With pending guards the single remaining read still needs the guarded statement.

The optimizer keeps bare SQL values such as `current_timestamp`, `false` and `NULL` out of column-based rewrites. Quoted columns with these names remain eligible. The volatility check recognizes quoted function names such as `pg_catalog."random"()` so separate calls stay independent. These rules apply with or without pending context guards.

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
-- One physical query serves all three callers.
```

---

### Pass 2: Guard-from-Read 1-Row CTE Reuse (`planReadEnvelopeGuardReuse`)

[Automatic context guards](./auth-and-middleware.md#automatic-read-guards) use a separate ordered set of checks. Each data query runs behind a `CASE` condition, so it cannot supply the rows that authorize it. The session can still deduplicate equivalent reads and coalesce eligible primary-key lookups. Every original query must meet the guarded SQL rules, even if an optimization removes it.

In an explicit-only `session.readWithGuards(...)` batch, `planReadEnvelopeGuardReuse` can share a read bounded to one row with a guard on the same table. The guard must include the read's equality conditions and matching parameter values. The read must also project the columns needed by the guard's remaining predicates. If extra guard predicates remain, equality on the **entire primary key** must establish uniqueness through schema metadata. `LIMIT 1` alone suffices only when no extra predicates remain. An arbitrary member of a tenant can lack the required role even when a different member qualifies. In that case the guard keeps its own query. The example below assumes `members.id` is the primary key.

**Separate lookups before reuse**

```sql
SELECT 1 FROM "members" WHERE "id" = $1 AND "role" = $2;
SELECT "id", "email", "role" FROM "members" WHERE "id" = $1 LIMIT 1;
```

**One shared lookup after reuse**

`compilePgReadEnvelope` binds the read once. The guard tests the role on that same row. This example abbreviates the guard's JSON encoding and shows the typed data projection in full.

```sql
WITH "_st_shared_r1" AS (
  SELECT "id", "email", "role" FROM "members" WHERE "id" = $1 LIMIT 1
)
SELECT
  to_json(ARRAY(SELECT 1 FROM "_st_shared_r1" WHERE "role" = $2)) AS "r0",
  (SELECT json_build_object(
     'names', (SELECT ARRAY(SELECT json_object_keys(row_to_json(q.*)))
               FROM "_st_shared_r1" q LIMIT 1),
     'types', (SELECT encode(record_send(ROW(m.*)), 'hex')
               FROM (VALUES (0)) seed LEFT JOIN "_st_shared_r1" m ON false)
   )::text || chr(10) || coalesce(string_agg(ROW(r.*)::text, ''), '')
   FROM "_st_shared_r1" r) AS "r1"
-- params: [actorId, "admin"]
```

The metadata and records reference `_st_shared_r1` directly. This avoids copying the shared result into another materialized CTE. An execution plan can show several scans of the shared row while accessing the underlying table only once. The [equivalence tests](../tests/integration/optimizer-guard-equivalence.test.ts) compare enabled and disabled plans for passing, failing and missing records.

---

### Pass 3: Schema-Aware PK Coalescing & Projection Merging (`planPkPointLookupCoalescing`)

`singletrip/pg` can merge concurrent lookups on a single-column primary key, including requests from Kysely, raw `pg` and Drizzle with different projections. Supply `TableOptimizerMetadata` through `introspectPgSchemaMetadata(pool)`, your own `SchemaMetadataProvider`, or `DrizzleSchemaMetadataProvider` in `singletrip/drizzle`. A `SELECT *` lookup requires the table's column list in order.

**Two concurrent lookups before merging**

```sql
SELECT "id", "name" FROM "organizations" WHERE "id" = $1;    -- orgAlphaId
SELECT "id", "credits" FROM "organizations" WHERE "id" = $1; -- orgBetaId
```

**One lookup for distinct inputs after merging**

```sql
WITH "_st_pk_rows" AS MATERIALIZED (
  SELECT "id", "name", "credits"
  FROM "organizations"
  WHERE "organizations"."id" = ANY($1)
)
SELECT r.*, k.position::text FROM "_st_pk_rows" r
JOIN pg_catalog.unnest($1) WITH ORDINALITY AS k(value, position)
  ON r."id" = k.value
-- params: [[orgAlphaId, orgBetaId]]
```

PostgreSQL evaluates the table lookup once and joins the matches to the typed input array. Its equality operator determines which positions match each row. For example, `1` and `1.00` can match the same numeric key, and different UUID spellings can find the same row. The connector uses the private position to route each result, restores the requested column order and aliases, and applies each caller's parsers. Object rows preserve aliases such as `__proto__` as own properties. Array rows retain positional order. Missing keys return empty row arrays.

Identical inputs share a position. If all inputs are identical, the lookup uses `= $1` directly. Null keys, possible array literals beginning with `{` or `[`, and unsupported query shapes keep their original scalar queries in the same round trip. The optimizer groups strings, numbers and bigints separately. A low-level driver parser that could change the private position prevents merging distinct keys. Custom parsers passed to `session.db.query` run after routing and remain supported.

PostgreSQL chooses the scan type. [The routing tests](../tests/integration/pg-pk-routing.test.ts) compare results with ordinary `pg` and use `EXPLAIN ANALYZE` to check that the merged query scans each tested table once.

---

### Pass 4: Cross-CTE Composite-Key & Tenant Predicate Pushdown (`propagateCompositeKeyPredicates`)

A compiled child read can benefit from a constant tenant filter for a partition key or leading index column. PostgreSQL may have no way to infer the constant through a scalar CTE reference. `compilePgFusePlan` adds the predicate only when the schema and the actual equality bindings establish all of the following.

- Both steps are supported simple reads. An equality on a child foreign-key column refers to a scalar output of an earlier parent read. The selected alias must map to the referenced physical column.
- Those mapped columns identify one parent by a full primary or unique key. For the example below, `deals.id` is independently unique. A constraint on `(org_id, id)` alone could allow two tenants to use the same ID.
- The composite foreign key is enforced and all child components are non-null. A nullable component can exempt a row from PostgreSQL's ordinary foreign-key check. Provide `TableOptimizerMetadata.notNullColumns` for non-key columns. Primary-key columns already imply this property.
- The parent has a non-null scalar equality for the missing child column. Both columns have compatible equality semantics. Missing evidence leaves the query unchanged.

This pass never adds filters to writes. A parent value in `UPDATE SET` does not constrain the target rows. This restriction is separate from the compiler's required write guards. Partition counts below illustrate the tested four-partition setup.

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
2. **Result size.** Pass 2 shares only reads bounded to one row. Each independent typed subquery still needs a materialized input for its metadata and records. Bound CTEs already supply that input. Both text and JSON projections collect the entire result in a single cell, so keep result sets small. See [PostgreSQL row transport](./architecture.md#how-postgresql-rows-reach-each-caller) for the formats used by each path.

---

## Configuration, `SchemaMetadataProvider`, & `pg_catalog` Introspection

Every optimizer pass is **100% ORM-agnostic**. `SessionOptions.schemaMetadata` (and `session.registerSchema(...)`) accepts either a plain `Record<string, TableOptimizerMetadata>` or any object implementing the generic `SchemaMetadataProvider` interface (`extractSchemaMetadata()`):

- **Raw `pg`, Kysely, Knex (`singletrip/pg`):** Call `await introspectPgSchemaMetadata(pool)` **once at startup** to load columns, nullability, eligible keys and composite foreign keys from `pg_catalog`. Introspection excludes unvalidated or deferrable constraints, ordinary inherited parents, and cross-schema or type/collation-incompatible foreign keys.
- **Custom ORMs / Codegen (`singletrip`):** Implement `SchemaMetadataProvider` and pass it to `sessionOptions.schemaMetadata` or `session.registerSchema(provider)`.
- **Drizzle (`singletrip/drizzle`):** `DrizzleSchemaMetadataProvider` implements `SchemaMetadataProvider` and is registered automatically when `{ schema }` is passed to `withDrizzle` / `createDrizzlePgSession`.

Drizzle and custom metadata describe application assumptions. Keep declarations aligned with the actual schema, search path, compatible types and collations, enforced non-deferrable constraints and nullability. Refresh the metadata after migrations. Omit uncertain facts or disable the affected pass. A missing optimization must never change authorization.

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
