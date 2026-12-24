# Batch & CTE Query Optimizer Plan

**Status:** Proposed Design & Implementation Plan  
**Target:** Optimize fused multi-query batches and cross-`await` CTE plans across `singletrip`, `singletrip/pg`, and `singletrip/drizzle`—capturing wins PostgreSQL's planner cannot see across sibling CTEs while respecting `pg_statistic` for intra-query planning.

---

## 1. Motivation: What PostgreSQL Does—and Does _Not_—Optimize Inside a Fused Envelope

When `singletrip/pg` fuses `N` queries into one `WITH "_st_q0" AS (...), "_st_q1" AS (...) SELECT ...` envelope, we eliminate `N - 1` network round trips (`25,000-80,000 µs` saved per trip).

However, **PostgreSQL has zero Multi-Query Optimization (MQO) across sibling CTEs**:

1. **No Common Subexpression Elimination (CSE):** Each CTE arm is planned in its own isolated `PlannerInfo` subplan. If Auth Middleware, Service A, and Service B independently run the exact same query (e.g., `SELECT * FROM organizations WHERE id = $1` or `SELECT count(*) FROM deals WHERE org_id = $1`), PostgreSQL executes it **multiple times** and serializes duplicate JSON arrays over the wire.
2. **No Guard-Read Sharing:** If middleware registers a lazy guard `EXISTS (SELECT 1 FROM members WHERE id = $1 AND role = 'admin')` and the route handler also loads `SELECT id, org_id, role, name FROM members WHERE id = $1`, PostgreSQL performs two separate index probes on `members`.
3. **No Cross-Query PK Merging:** If two modules issue `SELECT id, name FROM users WHERE id = $1` and `SELECT id, email FROM users WHERE id = $2` without going through a shared `CoalescingRepository`, PostgreSQL runs two index scans instead of one `WHERE id = ANY(...)` scan.
4. **No `EquivalenceClass` Predicate Pushdown Across CTE Subqueries:** Inside a single `JOIN`, PostgreSQL propagates transitive equalities (`a.org_id = d.org_id AND d.org_id = $1` -> `a.org_id = $1`). **Across a CTE boundary** (`WHERE deal_id = (SELECT id FROM "_st_r0")`), PostgreSQL treats the scalar subquery as an opaque `InitPlan` parameter (`$0`)—failing to prune declarative partitions (`PARTITION BY HASH (org_id)`) or use leading columns of multi-tenant composite indexes (`(org_id, deal_id)`).

---

## 2. Non-Goals & Hard Guardrails (Where We Trust PostgreSQL `pg_statistic`)

Before optimizing SQL at the framework layer, we establish two hard rules to avoid p99 regressions:

1. **Never Override Intra-Query `JOIN` Order or Force Index Hints from Static DDL:**
   - Schema DDL tells us _which indexes exist_, **not** `pg_statistic` (table cardinality, value histograms, Most-Common-Values skew, physical heap correlation, or buffer cache residency).
   - A predicate `WHERE org_id = $1 AND status = $2` may require an Index Scan when `$2 = 'pending'` (`0.1%` selectivity) and a Bitmap/Seq Scan when `$2 = 'archived'` (`95%` selectivity). PostgreSQL's cost-based C planner has live histograms; static DDL does not.
2. **Never Factor Multi-Row Subqueries into Shared CTEs Without a `LIMIT 1` / PK Uniqueness Guarantee:**
   - In PostgreSQL 12+, any CTE referenced **2 or more times** defaults to **`MATERIALIZED`**, spilling rows into an **unindexed Tuplestore**.
   - Reusing a **1-row PK/Unique lookup** or **scalar aggregate** CTE (`<= 1` row) is safe and fast. Factoring a 10,000-row intermediate scan into a shared CTE strips its B-tree indexes and breaks downstream Index Nested Loop joins.

---

## 3. Four Tiered Batch Optimization Passes

The optimizer runs as a fast, deterministic pipeline inside `SingleTripCoordinator` and `compilePgReadEnvelope` / `compilePgFusePlan` (targeting `< 50 µs` total JS overhead per batch).

### Pass 1: Exact Statement & Parameter Deduplication (Batch CSE)

- **Layer:** `singletrip` (`SingleTripCoordinator` — 100% dialect- & ORM-agnostic, zero DDL required).
- **How It Works:**
  - Before dispatching `executeReadBatch(items)`, compute a canonical fingerprint for each `ReadBatchItem`:
    `fingerprint = `${item.resultMode}:${normalizeWhitespace(item.payload.sql)}:${serializeParamsKey(item.payload.params)}``
  - Group all `PendingReadEntry` items sharing the same fingerprint into **one physical `ReadBatchItem`**, while retaining each caller's own `decodeRows` mapper (so a raw `pg` caller and a Drizzle caller running identical SQL still each receive their expected decoded shape).
  - Record `deduplicatedQueries` in `SessionMetrics` for observability in `Server-Timing`.
- **Impact:** Eliminates duplicate aggregations, duplicate tenant/user lookups across decoupled middlewares/services, and redundant JSON wire payload bytes with zero semantic risk.

---

### Pass 2: Guard-from-Read 1-Row CTE Reuse

- **Layer:** `singletrip/pg` (`compilePgReadEnvelope` & `compilePgFusePlan`).
- **How It Works:**
  - When a guarded read or unified `fuse` plan contains both:
    - A 1-row PK/Unique read CTE `_st_r_member`: `SELECT "id", "org_id", "role" FROM "members" WHERE "id" = $1 LIMIT 1`
    - A guard `_st_g0` filtering the **exact same table and PK equality** (`SELECT ... FROM "members" WHERE "id" = $1 AND "role" = $2`) whose referenced columns (`"id"`, `"role"`) are already projected by `_st_r_member`:
  - Rewrite `_st_g0` to evaluate directly over the 1-row CTE:
    ```sql
    "_st_g0" AS (
      SELECT EXISTS(
        SELECT 1 FROM "_st_r_member" WHERE "role" = $2
      ) AS "ok"
    )
    ```
  - **Ordering safety:** Only apply when `_st_r_member` precedes `_st_g0` (or in `readWithGuards` where reads and guards execute in one read-only snapshot and `_st_r_member` is bounded to `1` row by a PK/Unique equality or `LIMIT 1`).
- **Impact:** Auth guards become **0-scan in-memory checks** inside Postgres whenever the request also fetches the authenticated member/session/tenant row.

---

### Pass 3: Schema-Aware PK Coalescing & Projection Merging ("Zero-Boilerplate DataLoader")

- **Layer:** `singletrip/drizzle` (using Drizzle runtime table metadata) + optional `TableSchemaMetadata` registry in `singletrip/pg` for Kysely / raw `pg`.
- **Metadata Source:** Drizzle `schema` objects already expose primary keys, unique constraints, and exact column mappings in memory—no SQL DDL parser required.
- **How It Works:**
  - Identify "simple PK point-lookup" reads in the current batch: single-table `SELECT <cols> FROM "T" WHERE "T"."pk" = $x` (or `WHERE "T"."pk" IN (...)`) with no `GROUP BY`, `HAVING`, window functions, volatile functions (`random()`, `nextval()`), or `OFFSET`.
  - Group point-lookups on table `"T"` within the same tick:
    1. **Same PK value (`id = $1`), different column subsets** (e.g., `{ id, name }` + `{ id, plan, credits }`):
       Merge into **1 CTE** selecting the union `{ id, name, plan, credits } WHERE id = $1`, and project each caller's requested fields during JS row decoding.
    2. **Distinct PK values (`id = $1`, `id = $2`, `id = $3`)**:
       Coalesce into **1 CTE** `SELECT <union_cols> FROM "T" WHERE "T"."pk" = ANY($merged_array)`, index returned rows by `"pk"` in a JS `Map`, and distribute each caller's matching row(s) in original order.
- **Impact:** Delivers automatic `DataLoader` batching and column-union deduplication across microservices/modules even when callers write direct `session.db.select()...` or `db.query.users.findFirst(...)` queries instead of using `CoalescingRepository`.

---

### Pass 4: Cross-CTE Tenant & Composite-Key Predicate Pushdown

- **Layer:** `singletrip/pg` + `singletrip/drizzle` (schema FK / tenant-key registry).
- **Problem Solved:** PostgreSQL cannot push predicates across `(SELECT "id" FROM "_st_r0")` boundaries, breaking partition pruning and leading-column composite index usage (`(org_id, id)` / `(org_id, deal_id)`).
- **How It Works:**
  1. Register composite keys / tenant invariants from Drizzle schema (or explicit `tenantKey: "org_id"` / foreign-key declarations such as `(deals.org_id, deals.id) -> (deal_items.org_id, deal_items.deal_id)`).
  2. Build an **Batch Equivalence Graph** over equality predicates in the current CTE plan:
     - If `_st_r0` (on `deals`) establishes `deals.org_id = $1` (either in its `WHERE` clause or via an upstream tenant context guard), and
     - `_st_r1` (on `deal_items`) filters `deal_items.deal_id = (SELECT "id" FROM "_st_r0" LIMIT 1)`, and schema metadata declares `deal_items.org_id = deals.org_id` (composite FK or shared tenant key):
  3. Inject the provably implied equality directly into `_st_r1`:
     ```sql
     WHERE "deal_items"."deal_id" = (SELECT "id" FROM "_st_r0" LIMIT 1)
       AND "deal_items"."org_id" = $1
     ```
- **Safety Invariant:** Only propagate **provably sound functional equalities** (explicit composite foreign keys or user-declared tenant partition keys). Never guess column equivalence from column names alone (`org_id` without a declared FK/tenant rule is untouched).
- **Impact:** Restores **declarative partition pruning** (scanning `1` partition instead of `32+`) and unlocks **leading-column `(org_id, ...)` B-tree index scans** across dependent CTEs!

---

## 4. Observability & Configuration

1. **Opt-Out / Granular Control (`SessionOptions.optimizer`):**
   ```ts
   type BatchOptimizerOptions = {
     readonly deduplicateExactReads?: boolean; // default: true (Pass 1)
     readonly reusePkReadsForGuards?: boolean; // default: true (Pass 2)
     readonly coalescePkPointLookups?: boolean; // default: true when schema provided (Pass 3)
     readonly propagateCompositeKeyPredicates?: boolean; // default: true when composite FKs declared (Pass 4)
   };
   ```
2. **Metrics (`SessionMetrics` & `Server-Timing`):**
   - Track `logicalStatements` (how many queries application code issued) vs `physicalCtesExecuted` (how many CTEs actually ran after deduplication and PK coalescing).
   - Emit `Server-Timing: db;dur=14.2;desc="1-rtt;5-logical;2-ctes"`.

---

## 5. Phased Delivery

1. **Phase 1 (Immediate, Zero-DDL):** Implement **Pass 1 (Exact Batch CSE)** in `SingleTripCoordinator` + metrics (`logicalStatements` vs `statementsExecuted`) + unit and Docker Postgres tests verifying 3 identical queries across Drizzle/Kysely/raw `pg` compile to a single SQL query (not even a `WITH` wrapper when 3 identical reads collapse to `1` physical statement!).
2. **Phase 2 (With Cross-`await` Fusion):** Implement **Pass 2 (Guard-from-Read 1-Row CTE Reuse)** inside `compilePgFusePlan` / `compilePgReadEnvelope`, verified via `EXPLAIN (ANALYZE, FORMAT JSON)` asserting `1` index scan instead of `2` on `members`.
3. **Phase 3 (Schema-Driven):** Extract PK/Unique/Composite-FK metadata from Drizzle `schema` in `singletrip/drizzle` (and optional `PgSchemaMetadata` in `singletrip/pg`) to power **Pass 3 (PK Coalescing & Projection Merging)** and **Pass 4 (Cross-CTE Composite-Key Pushdown)**, verified against a partitioned PostgreSQL 16 table in Docker (`EXPLAIN` confirming partition pruning `Subplans Removed`).
