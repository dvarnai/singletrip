# singletrip

An opinionated, cleanly layered **1-RTT database framework** built on top of **Drizzle ORM**—usable anywhere PostgreSQL runs (Node.js, Docker, VPS, serverless) with **first-party Cloudflare Workers + Hyperdrive support** (`singletrip/cloudflare`).

Serverless edge apps rarely suffer from slow SQL execution—they suffer from **sequential round-trip waterfalls**: auth middleware (`RTT 1`) -> tenancy check (`RTT 2`) -> sequential queries (`RTT 3..4`) -> interactive transaction `BEGIN` / writes / `COMMIT` (`RTT 5..8`). `singletrip` gives every request a **hard budget of 1 database round trip** while keeping Drizzle's exact query builders, types, and schema ecosystem.

---

## Documentation

- [Architecture & Read Fusion](./docs/architecture.md) — Two-phase microtask quiescence barrier, DataLoader key coalescing, JSON read envelopes, and dialect-agnostic connector boundaries.
- [1-RTT Mutations & Guarded CTEs](./docs/mutations-and-guarded-ctes.md) — Replacing interactive transactions with atomic CTE plans, lazy `CASE WHEN` guard short-circuiting, and PostgreSQL `One-Time Filter` write gating.
- [0-RTT & Eager Auth Middleware](./docs/auth-and-middleware.md) — Edge signature pre-filtering, lazy `addContextGuard`, eager `verifyContextGuards` before external I/O, `readWithGuards`, and guard-to-HTTP-status mapping.
- [HTTP Framework Adapters (Hono, itty-router, Express)](./docs/http-frameworks.md) — First-class request lifecycle, lazy/eager auth middlewares, `GuardRejectedError` status mapping, and `Server-Timing` RTT headers.
- [Client-Side UUIDv7 IDs](./docs/client-side-ids.md) — Why client-generated monotonic UUIDv7s (`generateUuidV7` & `primaryUuidV7`) eliminate parent-child waterfalls and B-Tree fragmentation.
- [Cloudflare Workers & Hyperdrive Guide](./docs/cloudflare-hyperdrive.md) — Region placement, `withHyperdriveSession` per-invocation pooling (`max: 1`), and controlled budget escapes.
- [Contributor & Agent Rules](./AGENTS.md) — Hard quality gates, architectural boundaries, and documentation sync requirements.

---

## Quickstart

### 1. Define Schemas with Client-Side UUIDv7 Primary Keys

Use `primaryUuidV7()` from `singletrip/postgres` so IDs are generated monotonically on the Worker without waiting on database `RETURNING` round trips:

```ts
import { integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { primaryUuidV7 } from "singletrip/postgres";

export const organizations = pgTable("organizations", {
  id: primaryUuidV7(),
  name: text("name").notNull(),
  credits: integer("credits").notNull().default(0),
});

export const deals = pgTable("deals", {
  id: primaryUuidV7(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  ownerId: uuid("owner_id").notNull(),
  title: text("title").notNull(),
  amountCents: integer("amount_cents").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
```

### 2. Layer Purpose-Built Coalescing Repositories on Top of Drizzle

`session.db` is a real Drizzle `PgDatabase`—you can run `session.db.select(...)`, joins, aggregates, and `session.db.query.<table>.findFirst({ with: ... })` directly, and build domain repositories extending `DrizzleTableRepository`:

```ts
import { desc, eq } from "drizzle-orm";
import { DrizzleTableRepository, generateUuidV7 } from "singletrip";
import type { InferDatabaseSession } from "singletrip";

type AppSession = InferDatabaseSession<typeof createAppSession>;

export class DealRepository extends DrizzleTableRepository<
  typeof deals,
  typeof deals.id,
  AppSession["db"],
  AppSession["step"]
> {
  public constructor(session: AppSession) {
    super({
      session,
      name: "deals",
      table: deals,
      idColumn: deals.id,
      extractId: (row) => row.id,
    });
  }

  public listByOrg(orgId: string) {
    return this.db
      .select()
      .from(deals)
      .where(eq(deals.orgId, orgId))
      .orderBy(desc(deals.amountCents));
  }

  public createStep(input: {
    orgId: string;
    ownerId: string;
    title: string;
    amountCents: number;
  }) {
    const id = generateUuidV7();
    return this.step
      .insert(deals)
      .values({ id, ...input })
      .returning();
  }
}
```

### 3. Execute Auth + Reads or Multi-Table Mutations in 1 Round Trip

Use `singletrip/postgres` (`createPostgresSession` / `adaptNodePgPool` / `withPostgresPoolSession`) on Node.js / containers, or `singletrip/cloudflare` (`withHyperdriveSession` / `openHyperdriveSession`) on Cloudflare Workers + Hyperdrive:

```ts
import { and, eq, gt, sql } from "drizzle-orm";
import { withHyperdriveSession } from "singletrip/cloudflare";

export default {
  async fetch(request: Request, env: { DATABASE: Hyperdrive }): Promise<Response> {
    return withHyperdriveSession({
      binding: env.DATABASE,
      schema,
      action: async (session) => {
        // 0 RTTs in middleware: lazy guard inlined into the next read or mutation
        session.addContextGuard(
          "auth:session_active",
          session.db
            .select({ id: authSessions.id })
            .from(authSessions)
            .where(eq(authSessions.id, claims.sid)),
        );

        const dealRepo = new DealRepository(session);

        // 1 RTT atomic CTE: short-circuits on failed auth/quota guards, writes 0 rows if denied
        const outcome = await session.mutate({
          guards: {
            "domain:has_credits": session.db
              .select({ id: organizations.id })
              .from(organizations)
              .where(
                and(eq(organizations.id, claims.orgId), gt(organizations.credits, 0)),
              ),
          },
          steps: {
            createdDeal: dealRepo.createStep({
              orgId: claims.orgId,
              ownerId: claims.userId,
              title: "Global Enterprise Plan",
              amountCents: 250_000,
            }),
            debitOrg: session.step
              .update(organizations)
              .set({ credits: sql`${organizations.credits} - 1` })
              .where(eq(organizations.id, claims.orgId))
              .returning({ credits: organizations.credits }),
          },
        });

        if (!outcome.ok) {
          const status = outcome.failedGuards.includes("auth:session_active") ? 401 : 409;
          return Response.json({ failedGuards: outcome.failedGuards }, { status });
        }

        return Response.json(outcome.results.createdDeal[0], { status: 201 });
      },
    });
  },
};
```

---

## Public Exports Summary

### `singletrip` (Dialect-Agnostic Core & Repositories)

- `SingleTripSession` (`GuardCapableSession`, `InferDatabaseSession`) — Request-scoped façade exposing `db`, `step`, `addContextGuard`, `verifyContextGuards`, `readWithGuards`, `mutate`, `unwrap`, `coalesce`, `withAdditionalBudget`, and `metrics`.
- `SingleTripCoordinator` & `KeyCoalescer` — Core microtask quiescence scheduler, DataLoader key deduplicator, and RTT budget tracker.
- `DrizzleTableRepository` — Base repository class providing coalesced `findById`, `findByIds`, and custom `coalesceBy` loaders.
- `generateUuidV7` — Monotonic RFC 9562 UUIDv7 generator using WebCrypto (`crypto.getRandomValues`).
- `unwrapGuardedOutcome`, `defaultGuardFailureMapper`, `GuardRejectedError` — Ergonomic guard outcome unwrapping and `401` / `403` / `409` HTTP status resolution.
- `RoundTripBudgetExceededError`, `InteractiveTransactionForbiddenError`, `UnsupportedCapabilityError` — Typed runtime guardrail errors.

### `singletrip/hono`, `singletrip/itty`, `singletrip/express` (HTTP Router Adapters)

- `singletrip/hono`: `createHonoSingleTrip`, `singleTripHonoErrorHandler`.
- `singletrip/itty`: `createIttySingleTrip`, `singleTripIttyErrorHandler`.
- `singletrip/express`: `createExpressSingleTrip`, `singleTripExpressErrorHandler`.

### `singletrip/postgres` (Pure PostgreSQL Connector — Any Runtime)

- `createPostgresSession`, `adaptNodePgPool`, `openPostgresPoolSession`, `withPostgresPoolSession` — Pure `pg` session constructors and pool helpers (no Cloudflare/Hyperdrive coupling).
- `primaryUuidV7` — Drizzle `pg-core` UUID primary key column helper pre-wired with `$defaultFn(() => generateUuidV7())`.
- `PostgresConnector` — `DatabaseConnector` implementation executing single-query reads, fused JSON read envelopes, and guarded CTE mutation plans.
- `PgMutationStepFactory`, `PgInsertStepBuilder`, `PgUpdateStepBuilder`, `PgDeleteStepBuilder` — Typed step builders compiled into `session.mutate()`.
- `compilePgReadEnvelope`, `compilePgMutationPlan`, `offsetPgParameters`, `stripTrailingSemicolon` — Low-level SQL envelope and parameter re-indexing utilities.

### `singletrip/cloudflare` (First-Party Cloudflare Workers & Hyperdrive Layer)

- `withHyperdriveSession` & `openHyperdriveSession` — Per-invocation Cloudflare Hyperdrive lifecycle helpers (`poolMax: 1` default, automatic request teardown).

---

## Quality Commands

```bash
npm run check:strict       # TypeScript strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes
npm run lint               # ESLint strictTypeChecked + stylisticTypeChecked (--max-warnings=0)
npm run format:check       # Prettier verification
npm run test:architecture  # Architecture boundaries + documentation sync gate
npm run test               # Unit tests + disposable Docker PostgreSQL 16 integration tests
npm run quality            # Full gate suite
```
