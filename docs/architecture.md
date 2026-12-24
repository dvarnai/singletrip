# Architecture & Read Fusion

`singletrip` is organized as a **4-layer directed acyclic graph** enforced mechanically by `scripts/quality/check-architecture.mjs`:

1. **Layer 1 — Dialect-Agnostic Core (`singletrip` -> `src/core/` & `src/repositories/`)**
   - Microtask scheduling (`SingleTripCoordinator`), per-tick DataLoader deduplication (`KeyCoalescer`), `SingleTripSession`, `DrizzleTableRepository`, UUIDv7 generation (`generateUuidV7`), guard outcome helpers (`unwrapGuardedOutcome`, `defaultGuardFailureMapper`, `GuardRejectedError`), and strict round-trip budget enforcement (`RoundTripBudgetExceededError`, `InteractiveTransactionForbiddenError`, `UnsupportedCapabilityError`).
   - Zero database driver, HTTP router, or cloud-platform imports.
2. **Layer 2 — Pure Database Connectors (`singletrip/postgres` -> `src/connectors/<dialect>/`)**
   - Pure PostgreSQL + Drizzle query interception, SQL envelope compilation, and `pg` execution (`PostgresConnector`, `createPostgresSession`, `adaptNodePgPool`, `openPostgresPoolSession`, `withPostgresPoolSession`).
   - Completely independent of Cloudflare or Hyperdrive so Node.js, Bun, Docker, and bare-metal apps use `singletrip/postgres` directly.
3. **Layer 3 — First-Party Platform Integrations (`singletrip/cloudflare` -> `src/platforms/cloudflare/`)**
   - First-party Cloudflare Workers + Hyperdrive integration (`openHyperdriveSession`, `withHyperdriveSession`) built cleanly _on top of_ `singletrip/postgres` with Worker-tuned per-invocation socket management (`poolMax: 1`).
4. **Layer 4 — HTTP Router Toolkits (`singletrip/hono`, `singletrip/itty`, `singletrip/express` -> `src/http/`)**
   - Dialect-agnostic and platform-agnostic HTTP toolkits that pair equally well with `singletrip/postgres` (Node/containers) or `singletrip/cloudflare` (Cloudflare Workers + Hyperdrive).

---

## How Concurrent Reads Become 1 Round Trip

When application code executes multiple reads concurrently:

```ts
const [orgA, orgB, deals, relationalSummary] = await Promise.all([
  orgRepo.findById(idA),
  orgRepo.findById(idB),
  session.db.select().from(dealsTable).where(eq(dealsTable.orgId, idA)),
  session.db.query.organizations.findFirst({
    where: eq(organizations.id, idA),
    with: { members: true },
  }),
]);
```

`SingleTripCoordinator` drives a **microtask quiescence barrier**:

1. **Coalescer Dispatch Phase (`KeyCoalescer`):** `orgRepo.findById(idA)` and `orgRepo.findById(idB)` merge into a single `SELECT ... FROM "organizations" WHERE "id" IN ($1, $2)` Drizzle query (deduplicating repeated keys).
2. **Thenable Unwrap Quiescence:** V8's `PromiseResolveThenableJob` unwraps Drizzle `QueryPromise` builders passed directly to `Promise.all` or returned from `async` helpers, enqueueing their prepared queries into `SingleTripCoordinator`.
3. **Single-Trip Flush (`PostgresConnector.executeReadBatch`):**
   - If **only 1** SQL statement was queued in the tick, `PostgresConnector` executes it directly over `pg` in array-row mode with zero JSON wrapping overhead.
   - If **2 or more** SQL statements were queued, `compilePgReadEnvelope` fuses them into a single outer `SELECT`:

```sql
SELECT
  COALESCE(
    to_json(ARRAY(
      SELECT json_build_array("_st_q0"."c0", "_st_q0"."c1", "_st_q0"."c2"::text)
      FROM (<shifted query 0>) AS "_st_q0" ("c0", "c1", "c2")
    )),
    '[]'::json
  ) AS "r0",
  COALESCE(
    to_json(ARRAY(
      SELECT json_build_array("_st_q1"."c0", "_st_q1"."c1")
      FROM (<shifted query 1>) AS "_st_q1" ("c0", "c1")
    )),
    '[]'::json
  ) AS "r1";
```

### Why Positional Derived Aliases + Selective `::text` Casts Matter

- **No Duplicate-Column Collisions:** Wrapping `FROM (<query>) AS "_st_q0" ("c0", "c1", ...)` renames columns by position, so joins selecting `"organizations"."id"` and `"deals"."id"` never collide (unlike `row_to_json(sub)`).
- **Deterministic `ORDER BY` Preservation:** `ARRAY(SELECT ... FROM (<ordered query>))` preserves the exact subquery row ordering.
- **Zero Precision Loss on 64-bit Types:** Columns backed by `PgBigInt64`, `PgNumeric`, `PgTimestamp`, `PgDate`, or `PgInterval` project `::text` inside `json_build_array(...)`, delivering the exact string format Drizzle's `mapFromDriverValue` decoders expect without IEEE-754 float64 truncation.
- **Safe Parameter Re-Indexing:** `offsetPgParameters` and `stripTrailingSemicolon` shift positional `$1..$N` placeholders across fused queries while ignoring `$1` tokens inside single-quoted literals, `E'...'` escaped strings, `"..."` identifiers, `$$...$$` / `$tag$...$tag$` dollar-quoted blocks, and nested comments.
