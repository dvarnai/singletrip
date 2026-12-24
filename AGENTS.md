# Working on singletrip

Read `README.md` and the `docs/` guides before changing core scheduling, connectors,
repositories, or schema helpers. Never commit or ship changes with failing quality gates.

## Hard rule: keep documentation synchronized

- **Documentation is part of the build, not an afterthought.** Every change to public
  exports, query compilation, round-trip budget semantics, identity generation, auth
  guard behavior, connector capabilities, or quality rules **must** update `README.md`
  and the owning guide under `docs/` in the same change.
- `scripts/quality/check-architecture.mjs` enforces that `AGENTS.md`, `README.md`, and
  all core `docs/*.md` files exist, contain no broken local file links, and document
  every public runtime export from `src/index.ts`, `src/connectors/postgres/index.ts`,
  `src/platforms/cloudflare/index.ts`, `src/http/hono/index.ts`,
  `src/http/itty/index.ts`, and `src/http/express/index.ts`. An undocumented export or
  stale guide is unfinished work.

## Required architectural boundaries

- **Strict 4-layer dependency DAG:**
  1. **Core & Repositories (`src/core/`, `src/repositories/`):** Dialect-agnostic and
     platform-agnostic. Cannot import from `src/connectors/`, `src/platforms/`, or
     `src/http/`.
  2. **Database Dialect Connectors (`src/connectors/<dialect>/`):** Pure database
     engine connectors (e.g. `src/connectors/postgres/`). Must work in any Node/server
     environment without Cloudflare or Hyperdrive coupling (`platform-leak` and
     `layer-boundary` forbid referencing Hyperdrive, `src/platforms/`, or `src/http/`).
  3. **First-Party Platform Integrations (`src/platforms/cloudflare/`):** First-party
     Cloudflare Workers + Hyperdrive integration built cleanly on top of
     `src/connectors/postgres/` and `src/core/`.
  4. **HTTP Framework Adapters (`src/http/`):** Dialect-agnostic, platform-agnostic, and
     structurally typed with zero hard runtime imports of `hono`, `itty-router`, or
     `express`.
- **1-RTT request budget by default:** Every `SingleTripSession` defaults to
  `maxRoundTrips: 1`. Do not weaken the default budget. Sequential waterfalls must
  either be restructured into concurrent reads / `DrizzleTableRepository` coalescers /
  `session.mutate()` plans, or explicitly justified with `session.withAdditionalBudget()`.
- **No interactive transactions:** `session.db.transaction()` must remain forbidden
  (`InteractiveTransactionForbiddenError`). Multi-step writes and preconditions belong
  in 1-RTT `session.mutate({ guards, steps })` plans.
- **Client-side UUIDv7 identity:** Application entities must use client-generated
  monotonic UUIDv7 identifiers (`generateUuidV7` / `primaryUuidV7`) rather than
  `SERIAL` sequences or database-side `gen_random_uuid()`, enabling cross-table 1-RTT
  inserts without `RETURNING` waterfalls while preserving B-Tree locality.
- **Zero-RTT middleware by default, explicit eager auth before non-DB side effects:**
  Authentication and tenancy middlewares must never `await` database queries by default;
  verify signatures/tokens in CPU at the edge and register lazy live checks via
  `session.addContextGuard(...)`. When a route must act **before** any database call
  (such as R2/S3 downloads, LLM streaming, Stripe charges, or waking external services),
  call `await session.verifyContextGuards(...)` explicitly so the registered guards
  execute eagerly in 1 fused round trip before external I/O runs.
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
- Test connector behavior against real disposable PostgreSQL in Docker
  (`@testcontainers/postgresql`), asserting exact wire-level round-trip counts (`1 RTT`)
  and execution short-circuiting (`EXPLAIN ANALYZE`). Run `npm run quality` before
  completing any task.
