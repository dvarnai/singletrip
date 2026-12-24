# Working on singletrip

Read `README.md` and the `docs/` guides before changing core scheduling, driver
connectors, ORM layers, platforms, or HTTP adapters. Never commit or ship changes with
failing quality gates.

## Hard rule: keep documentation synchronized

- **Documentation is part of the build, not an afterthought.** Every change to public
  exports, query compilation, round-trip budget semantics, identity generation, auth
  guard behavior, driver/ORM capabilities, or quality rules **must** update `README.md`
  and the owning guide under `docs/` in the same change.
- `scripts/quality/check-architecture.mjs` enforces that `AGENTS.md`, `README.md`, and
  all core `docs/*.md` files exist, contain no broken local file links, and document
  every public runtime export across all 9 entrypoints (`src/index.ts`,
  `src/connectors/pg/index.ts`, `src/orm/drizzle/index.ts`,
  `src/platforms/cloudflare/index.ts`, `src/http/hono/index.ts`,
  `src/http/itty/index.ts`, `src/http/express/index.ts`,
  `src/compiler/index.ts`, and `src/compiler/register.ts`). An undocumented export or
  stale guide is unfinished work.

## Required architectural boundaries

- **Strict 6-layer ORM-agnostic dependency DAG:**
  1. **Core (`src/core/`):** 100% ORM-agnostic, database-agnostic, and
     platform-agnostic (`SingleTripCoordinator`, `KeyCoalescer`, `CoalescingRepository`,
     `SchemaMetadataProvider`, `deduplicatePendingReads`, `normalizeQuerySource`,
     `fused`, `executeCompiledFusePlan`, `generateUuidV7`, budgets, guards). Cannot
     import `pg`, `drizzle-orm`, `typescript`, or any other layer.
  2. **Driver Connectors (`src/connectors/pg/`):** Pure `node-postgres` (`pg`) driver
     proxy (`SingleTripPgClient`), `pgSql`, `introspectPgSchemaMetadata`, and SQL
     envelope/CTE/fuse compilers and batch optimizer passes. Must work with any ORM or
     SQL builder (raw `pg`, Kysely, Knex, Drizzle) with zero `drizzle-orm` or
     Cloudflare/Hyperdrive references (`orm-leak`, `orm-boundary`, and `platform-leak`
     enforce this). Any schema-aware optimization must consume the generic
     `TableOptimizerMetadata` / `SchemaMetadataProvider` contract—never ORM-specific
     types.
  3. **First-Party ORM Layers (`src/orm/drizzle/`):** First-party Drizzle integration
     built on official `drizzle-orm/node-postgres` + `src/connectors/pg/` without
     subclassing private Drizzle `PgSession` internals. Cannot depend on platforms, HTTP
     adapters, or `src/compiler/`.
  4. **First-Party Platform Integrations (`src/platforms/cloudflare/`):** ORM-agnostic
     Cloudflare Workers + Hyperdrive lifecycle built on `src/connectors/pg/`. Cannot
     import `drizzle-orm`, HTTP adapters, or `src/compiler/`.
  5. **HTTP Framework Toolkits (`src/http/`):** ORM-agnostic, dialect-agnostic,
     platform-agnostic, and structurally typed with zero hard runtime imports of `hono`,
     `itty-router`, or `express`.
  6. **Build-Time Compiler (`src/compiler/`):** ORM-agnostic TypeScript AST transform
     (`transformSingleTripFused`) and bundler plugins (`singleTripVitePlugin`,
     `singleTripEsbuildPlugin`, `singleTripRollupPlugin`). May only depend on `src/core/`
     and `typescript`; runtime layers must never import `src/compiler/` so Worker bundles
     carry zero compiler weight (`compiler-boundary` enforces this).
- **1-RTT request budget by default:** Every `SingleTripSession` defaults to
  `maxRoundTrips: 1`. Do not weaken the default budget.
- **No interactive transactions:** `BEGIN` / `START TRANSACTION` over
  `SingleTripPgClient` (including `db.transaction()` in Drizzle or Kysely) must remain
  forbidden (`InteractiveTransactionForbiddenError`).
- **Client-side UUIDv7 identity:** Application entities must use client-generated
  monotonic UUIDv7 identifiers (`generateUuidV7` / `primaryUuidV7`) rather than
  `SERIAL` sequences or database-side `gen_random_uuid()`.
- **Zero-RTT middleware by default, explicit eager auth before non-DB side effects:**
  Register lazy checks via `session.addContextGuard(...)` (`0 RTT`), and call
  `await session.verifyContextGuards(...)` (`1 RTT`) when acting before any database
  call.
- **Declaration ownership:** Own every named `type` alias inside a `types/` directory
  and every named `interface` inside an `interfaces/` directory, strictly one named
  declaration per file.

## Quality gates

- Enforce strict TypeScript (`tsconfig.quality.json`: `strict`,
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`),
  ESLint (`--max-warnings=0` with `strictTypeChecked` + `stylisticTypeChecked`),
  Prettier, and `scripts/quality/check-architecture.mjs`.
- Do not add `any`, `eslint-disable`, `@ts-ignore`, `@ts-nocheck`, coverage ignore
  comments, `.only`, or `.skip`. Fix every violation in its owning module.
- Keep production modules below 400 meaningful lines, test modules below 600,
  functions below 100, and cyclomatic complexity at most 20.
- Test against real disposable PostgreSQL in Docker (`@testcontainers/postgresql`),
  exercising raw `pg`, Kysely, Drizzle, and HTTP routers while asserting exact wire
  round-trip counts (`1 RTT`). Run `npm run quality` before completing any task.
