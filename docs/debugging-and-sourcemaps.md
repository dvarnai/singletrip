# Debugging, Source Maps, & SQL Provenance

Start with `session.inspectPlan()` on the request session. It works with ordinary runtime queries and requires no compiler. For a compile-time rejection, jump to the [compilation report](#compilation-report). For database costs, use PostgreSQL's own planner.

## Inspect a request

`session.inspectPlan()` returns an isolated `ExecutionPlan` snapshot. Call it in a debugger or a `finally` block after the relevant promises settle. It never schedules a flush, spends a trip, runs `EXPLAIN` or repeats a write.

```ts
import type { ExecutionPlan, QuerySession } from "singletrip";
import type { PgSingleTripSession } from "singletrip/pg";

function findProject(session: QuerySession<PgSingleTripSession>, id: string) {
  return session.db.query("SELECT id FROM projects WHERE id = $1", [id]);
}

export async function inspectProjects(
  session: PgSingleTripSession,
  id: string,
  report: (plan: ExecutionPlan) => void,
) {
  try {
    return await Promise.all([findProject(session, id), findProject(session, id)]);
  } finally {
    report(session.inspectPlan());
  }
}
```

With the default optimizer and no guards, the two identical calls above produce this abbreviated attempt.

```json
{
  "source": "reads",
  "status": "completed",
  "trip": 1,
  "operations": [
    { "kind": "read", "label": "select:projects" },
    { "kind": "read", "label": "select:projects" }
  ],
  "optimizations": [{ "kind": "deduplication", "operations": [0, 1] }],
  "failedGuards": []
}
```

### Read the evidence

- `roundTripsUsed` and `maxRoundTrips` reflect the current budget scope. `coalescedLookups` counts extra callers sharing a loader. One loader may issue several queries. `session.metrics()` gives statement counters and the charged history.
- `attempts` holds the latest 64 scheduling decisions in start order, including driver refusals. `omittedAttempts` counts older entries. Queued operations appear when their group starts flushing. A call rejected before it reaches scheduling, a compiler error or an application exception during replay may have no corresponding attempt.
- Each `ExecutionAttempt` describes one `reads` or `writes` group, explicit `mutation`, compiled `fused` stage or `driver` refusal. `explanation` describes the grouping or failure. `trip` is the one-based budget charge. A null value means no trip has been charged. A charge alone cannot establish that PostgreSQL received or committed a statement.
- `operations` contains guard names, query labels, named writes and explicit `snapshot` reads. It describes the plan, including steps that a guard may suppress. It gives no execution order for sibling writes. Compiled stages list checks, physical steps and duplicate callers. `optimizations[].operations` uses **zero-based** indexes into that same list. With a pending guard in slot 0, the same duplicate reads move to slots 1 and 2.
- Look for `deduplication`, `primary-key-coalescing`, `guard-read-reuse` and `predicate-pushdown`. These are selected rewrites. A guard may still reject execution. A custom connector can omit optimizer reporting. Use [the optimizer guide](./batch-query-optimizer.md) to verify actual scans.
- `pending` means dispatch is in progress. `completed` means the connector and result handling completed. Explicit read checks can complete with `failedGuards` and an `ok: false` outcome. `denied` identifies a blocked operation, including an explicit denied mutation. `rejected` occurs before a charge. `failed` follows a charge and can include a single caller's parser failure. A successful dispatch can still be followed by application or replay errors.

**Logging.** Plans leave out SQL text, parameter lists, rows, free-form error messages and budget reasons. Labels outside a restricted 120-character identifier format become `[redacted]`. Table names, guard names and step labels can still disclose application information. Use fixed, non-sensitive names. Keep snapshots in trusted diagnostics. Do not send them to clients.

### Did the compiler run?

A `read-fused` entry in `session.metrics().history` can come from ordinary concurrent reads or a single read with a pending guard. A `mutation-plan` entry can come from a direct write. To distinguish these runtime paths from compiled work, check `session.inspectPlan().attempts`. A compiled stage has `source: "fused"`. The [compilation report](#compilation-report) covers the optional transform.

### Act on a refusal

Read `attempt.diagnostic.code`, `reason` and `hint`. Public SingleTrip error classes also expose `error.hint`, including build errors with a source location. Keep handling typed errors and explicit outcomes in application code. Messages and explanations are for people.

| Code                                                                                          | First action                                                                                            |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `budget_exceeded`                                                                             | Inspect the preceding trip. Start independent reads together or budget a genuine dependency explicitly. |
| `guard_rejected`, `guards_changed`                                                            | Inspect `failedGuards`. Register stable checks before starting work. Preserve every required check.     |
| `mixed_read_write`, `guarded_callback_write`                                                  | Move preconditions and writes into `mutate`. Snapshot reads cannot authorize writes.                    |
| `overlapping_writes`, `batch_too_large`                                                       | Combine overlapping changes into one set-based statement or reduce the independent group.               |
| `unsupported_guard_query`, `unsupported_query`, `invalid_parameters`, `unsupported_connector` | Check SQL shape, bind positions and connector capabilities. Keep guards in force.                       |
| `interactive_transaction`                                                                     | Express the atomic work as one SQL statement or mutation plan.                                          |
| `fusion_rejected`, `capture_failed`, `replay_mismatch`, `untransformed_fusion`                | Check the build report, session ownership and the order of replayed calls.                              |
| `query_failed`                                                                                | Inspect the original driver or decoder error privately. Confirm the outcome before retrying any write.  |

---

## 1. V3 Source Maps Across Bundlers & Plain Node.js

`transformSingleTripFused(code, options)` generates a standards-compliant ECMA-426 **Revision 3 VLQ Source Map** (`result.map`) mapping every statement inside a lowered `@fused` or `"use singletrip"` body—as well as every unpatched line before and after it—back to its exact original TypeScript line and indentation column.

### Vite, Vitest, & Rollup (`singleTripVitePlugin` / `singleTripRollupPlugin`)

Enabled by default (`sourcemap: true`). Both plugins return `{ code: result.code, map: result.map }`, which Vite, Vitest, and Rollup automatically chain with downstream TypeScript / esbuild / SWC transforms:

```ts
import { singleTripVitePlugin } from "singletrip/compiler";
import { defineConfig } from "vite";

export default defineConfig({
  build: { sourcemap: true },
  plugins: [singleTripVitePlugin({ sourcemap: true })],
});
```

### Cloudflare Workers / `wrangler` / esbuild (`singleTripEsbuildPlugin`)

esbuild's `onLoad` plugin API consumes inline data-URI source maps. `singleTripEsbuildPlugin` automatically appends `encodeInlineSourceMapComment(result.map)` (`//# sourceMappingURL=data:application/json;charset=utf-8;base64,...`), which esbuild chains into your Worker's `worker.js.map` whenever esbuild / `wrangler` runs with sourcemaps enabled.

The esbuild adapter evaluates JavaScript filters in JavaScript, including expressions that esbuild's native regex engine cannot parse. The suite bundles and executes actual esbuild and Rollup output under Node with `--enable-source-maps`. It checks the original throw line and verifies that a fused plan ran. Stage splitting also preserves source lines for unbraced guards.

For a rejected query, check the receiver’s type and its import in the transformed file. For a rejected assignment, check whether the target belongs to another stage or an outer scope. If `assertStandaloneFusePlan` throws at runtime, move the nested barrier or stage split to the outermost workflow. Marking the parent call replayable cannot bypass that check.

An unrecognized call now throws `UnfusableBarrierError` during transformation. Check its `location` and `reason`. Check whether the helper uses [supported repository code](./cross-await-fusion.md#what-the-compiler-can-infer), and whether the compiler can follow its imports. For more complex helpers, verify that the compiler can see the concrete class and its `@replayable`, `@replayable({ writes: true })` or `@barrier` declaration imported from `singletrip`. Check `hasWrites` and the location of each barrier in the generated code. For individual calls, the `/* @singletrip-replayable */`, `/* @singletrip-replayable write */` and `/* @singletrip-barrier */` comments remain available. The marker must reach the compiler before comments are stripped. See [the replay rules](./cross-await-fusion.md).

### Plain Node.js Without a Bundler (`singletrip/register`)

When running `.ts` or `.js` files directly via `node --import singletrip/register`:

1. `registerSingleTripHooks` automatically calls Node's built-in `process.setSourceMapsEnabled(true)` (no extra `--enable-source-maps` flag needed unless disabled via `registerSingleTripHooks({ sourcemap: false })`).
2. For `.ts` files, `registerSingleTripHooks` chains `transformSingleTripFused`'s V3 source map through TypeScript's `ts.transpileModule` source map via `composeV3SourceMaps(upstream, downstream)` and embeds the composed inline map—so thrown errors and Node Inspector (`--inspect`) breakpoints report **exact original `.ts` line numbers**.

### Compilation report

Use `analyzeSingleTripFusion` to audit a source file without running the application or returning executable code. Supply the original TypeScript and real path so imports can be resolved.

```ts
import { readFileSync } from "node:fs";
import { analyzeSingleTripFusion } from "singletrip/compiler";

const fileName = "src/inventory.ts";
const source = readFileSync(fileName, "utf8");
const report = analyzeSingleTripFusion(source, { fileName });
console.table(report);
if (report.some((entry) => entry.status === "rejected")) process.exitCode = 1;
```

In a SingleTrip checkout, run `npm run --silent inspect:fusion -- src/inventory.ts src/orders.ts` to print the same report as JSON. It exits with 1 for a rejection and 2 for an input error.

Each `FusionReportEntry` gives the `file`, one-based `line`, `targetName`, `status`, `estimatedRoundTrips` and `reason`.

| Status     | Meaning                                                                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `fused`    | Compilation succeeded for this target. Each planned database stage counts as one trip. Query-free methods and barrier-only methods have zero.  |
| `skipped`  | An async function had no applicable opt-in, or an inherited opt-in left a synchronous helper or declared helper alone. The estimate is `null`. |
| `rejected` | The line identifies the failing code. No valid plan exists for this target. The estimate is `null`.                                            |

Read `reason` alongside the count. It points to the line of a read that needs a fresh snapshot, a guard that runs in JavaScript before or after a write, or an external barrier. A trailing barrier can appear in a one-trip plan. If a visible repository method fails inference, look for the file and line of the unsupported operation inside the helper as well as the call site.

The estimate assumes all stages run. A guard may stop the workflow sooner. Opaque helper calls may capture no queries, and external services have their own latency. Verify dispatches using `session.metrics()`. The estimate neither changes the budget nor guarantees a trip count.

`transformSingleTripFused` exposes the same `report` on success. Set `onReport(entry)` on the transform, a bundler plugin or `registerSingleTripHooks` to receive all entries before a rejection throws `UnfusableBarrierError`. A single rejection blocks output for the whole module. Include and exclude filters still control which files reach adapters. To check for missing plugin coverage, compare the standalone analysis with what the build reports.

If a binding shadows a generated helper, the compiler points to the conflicting declaration. Rename that binding. Names such as `__st`, `__stExecFuse`, `__stGuard`, `__stAssertStandalone` and the early-return flag `__stEarly` have runtime roles. Ordinary property names can stay unchanged.

### Inspecting decisions and loops

The report gives an upper estimate for supported input choices and batches. Check the actual wire count on a selected query, a literal exit and an empty array. An opaque conditional return must report a rejection. A marker-only plan with a zero-trip estimate cannot represent an unknown conditional query.

- Inspect `__stAssertStandalone` before input selection and `__st.batchInputs` inside the batch memo. A rejected batch may contain holes, index getters or more than 100 values.
- For database-selected terminal reads, look for `__st.branch` and `_st_read_branch`. Compare the selected path with the JavaScript test on hydrated rows. Test missing rows, a match on the second row only, duplicate SQL in both arms and an empty selected result. A mismatch fails replay. Check ordering, null handling, default parsers and SQL casts.
- For scalar parameters, the report identifies parameters computed in SQL. Look for `__st.count`, `__st.choose` or `__st.arithmetic` on capture. Check zero, one and several input rows. A symbolic JavaScript computation cannot be fixed by marking it replayable. Use a [supported SQL expression](./cross-await-fusion.md#pass-computed-values-to-sql) or move the computation after hydration.

### Programmatic Source-Map Helpers (`singletrip/compiler`)

Custom build pipelines can inspect or compose `singletrip` source maps directly:

- `composeV3SourceMaps(upstream, downstream)` — Chains two `SourceMapV3` payloads (`stage0 <- stage1 <- stage2`).
- `encodeInlineSourceMapComment(map)` — Formats a `SourceMapV3` as a base64 `//# sourceMappingURL=...` comment.
- `decodeSourceMapLines(map)` — Decodes VLQ segments into `DecodedSourceMapAnchor[][]` (`{ genCol, sourceIdx, origLine, origCol }`) for tooling and assertions.

---

## 2. Tracing PostgreSQL Queries Back to TypeScript (`EXPLAIN ANALYZE` & Slow Logs)

Every `@fused` / `"use singletrip"` CTE compiled by `compilePgFusePlan` embeds two source-level provenance markers directly in the generated SQL:

1. **Leading Method Comment (`/* singletrip:fuse <file>:<line> */`):**
   Prepended to the `WITH` statement so `pg_stat_statements`, PostgreSQL slow-query logs (`log_min_duration_statement`), and PlanetScale Query Insights identify the exact TypeScript file and method declaration line.
2. **Line-Tagged Guard & Step CTE Names (`_st_g0_L48`, `_st_r0`, `_st_w1`):**
   Every lowered `if (...) throw/return` guard includes its 1-based TypeScript line number (`L48`) in the CTE identifier:

```sql
/* singletrip:fuse src/services/billing.service.ts:41 */
WITH
  "_st_r0" AS (SELECT "id", "credits" FROM "organizations" WHERE "id" = $1 LIMIT 1),
  "_st_g0_L48" AS (
    SELECT (
      EXISTS(SELECT 1 FROM "_st_r0")
      AND EXISTS(SELECT 1 FROM "_st_r0" WHERE "_st_r0"."credits" >= $2)
    ) AS "ok"
  ),
  ...
```

When running `EXPLAIN (ANALYZE, BUFFERS)` on a captured statement, look for:

- `InitPlan` / `One-Time Filter: $k` above `ModifyTable` (`Insert` / `Update` / `Delete`) nodes — confirms failed guards skip target heap/index writes with `never executed`.
- `"_st_shared_r*"` CTEs — confirms **Pass 2** shared a 1-row PK/unique read with an auth guard (`1` index scan instead of `2`).
- `WHERE "table"."id" = ANY($1)` — confirms **Pass 3** auto-coalesced distinct PK point-lookups.

---

## 3. Runtime RTT, Coalescing, & Deduplication Telemetry

Call `session.metrics()` at the end of any request or test—or inspect the `Server-Timing` HTTP response header emitted automatically by `singletrip/hono`, `singletrip/itty`, and `singletrip/express`:

```http
Server-Timing: singletrip;desc="1 RTT (2 stmts, 3 coalesced, 2 deduped)"
```

| `SessionMetrics` Field       | Meaning                                                                               |
| :--------------------------- | :------------------------------------------------------------------------------------ |
| `roundTripsUsed`             | Budgeted dispatch attempts (`maxRoundTrips` defaults to `1`)                          |
| `statementsExecuted`         | Planned statements or branches after optimization                                     |
| `logicalStatements`          | Total queries issued by application code before Pass 1 & Pass 3 optimization          |
| `deduplicatedStatements`     | Logical work removed by statement deduplication and PK merging                        |
| `coalescedLookups`           | Lookups merged via `CoalescingRepository` / `DrizzleTableRepository` (`KeyCoalescer`) |
| `history[i].labels`          | Ordered labels (`guard:auth:active`, `select:deals`, `mutate:debit`) in trip `i`      |
| `history[i].allowanceReason` | Audit reason string when trip `i` ran under `withAdditionalBudget` / `maxStages: 2`   |

---

A trip is charged before the connector executes and can include a failed attempt. Use a query recorder for actual driver calls and PostgreSQL execution plans for scan counts. Unused callback allowances expire on both success and failure.

A [guarded direct read](./auth-and-middleware.md#automatic-read-guards) records a `read-fused` trip even for one `SELECT`. Look for ordered `guard:…` labels before the read labels. Registration costs zero trips. A denial spends one trip, skips result decoding and rejects the direct callers with the first failed guard. A pre-dispatch failure can mean an unsupported query, a replaced check or inconsistent SQL or parameters from a shared guard builder. Check all original queries, including duplicates. Keep the query and its parameter values stable until settlement.

For [guarded direct writes](./mutations-and-guarded-ctes.md#automatic-context-guards), look for one `guard:…` label per pending check before the write labels. A denial uses one trip and rejects the whole statement with `GuardRejectedError`. Check the first failed guard. If the trip count is zero, check the guard SQL and write shape even for a single write. Replacing a pending check while writes are queued also prevents dispatch.

For [automatic write batches](./mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes), look for one `mutation-plan` entry with one `mutate:…` label per write. Repeated labels are expected. With both `batchIndependentWrites` and `allowPreWriteSnapshotReads` enabled, a mixed trip also lists its snapshot reads after the write labels. A read returning the old value is expected even if the update was queued first. Inspect `RETURNING` for the new value. If no trip was charged, check the emitted SQL, overlap between target tables, mixed reads and writes, and the allowance shared by all callers. A rejected parser after a charged trip can mean the write already committed.

## 4. Inspecting Transformed Code & Using the `singletrip-debug` Agent Skill

For new code, use the [`singletrip-fusion` skill](../.agents/skills/singletrip-fusion/SKILL.md) to plan call order, stages and annotation choices. Copy its folder from `node_modules/singletrip/.agents/skills/` into the project’s `.agents/skills/` if needed. The package checks its raw SQL example against the PostgreSQL integration suite.

The npm package includes the [`singletrip-debug` skill](../.agents/skills/singletrip-debug/SKILL.md), its [error playbook](../.agents/skills/singletrip-debug/references/error-playbook.md) and a command-line inspector. The inspector reads the source file and prints generated code and source mappings without running your application. It needs the optional TypeScript peer.

Run these commands from the application root with an npm installation.

```bash
npm install singletrip
npm install --save-dev typescript@^5.7.2
node node_modules/singletrip/.agents/skills/singletrip-debug/scripts/inspect-fused.mjs path/to/service.ts
```

For an agent that discovers skills in `.agents/skills/`, copy the complete `node_modules/singletrip/.agents/skills/singletrip-debug` directory into that folder. Keep its `references/` and `scripts/` subdirectories together. The inspector also runs directly from the repository after `npm ci`.

```bash
node .agents/skills/singletrip-debug/scripts/inspect-fused.mjs path/to/service.ts
```

The inspector uses `transformSingleTripFused` and `decodeSourceMapLines`. Look for `orig L4` beside a generated statement to trace it to input line 4. A blocked transformation prints `UnfusableBarrierError` with the original file and line to standard error and exits with status 2. A file without a fusion directive or decorator produces a message and exits successfully.

For contributors, `npm run test:architecture` checks that all nine package exports and their declaration paths match the source aliases in `tsconfig.json`. Vitest uses those aliases so tests can run before a build. `npm run test:package` installs the tarball in a separate consumer and checks both successful inspection and a rejected call using the installed compiler.

---

## 5. Quick Error Diagnosis Cheat Sheet

| Error Class                            | Root Cause                                                                                       | Recommended Fix                                                                                                                                                                               |
| :------------------------------------- | :----------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RoundTripBudgetExceededError`         | Sequential `await` query ran after `maxRoundTrips: 1` was already consumed                       | Check the [decision table](./semantic-contract.md#the-session-api). Start independent reads together, use a join or guard for dependencies, or scope a necessary additional trip.             |
| `UnfusableBarrierError`                | Unverified receiver, external mutation, nested barrier, snapshot conflict or unsupported flow    | Use typed session proxies and stage-local variables. Move effects and stage boundaries to the outer workflow. Read writes through `RETURNING`.                                                |
| `UntransformedFuseError`               | `@fused` ran without `singletrip/compiler` bundler plugin or `node --import singletrip/register` | Add `singleTripVitePlugin()` / `singleTripEsbuildPlugin()`, or launch Node with `node --import singletrip/register`                                                                           |
| `InteractiveTransactionForbiddenError` | `db.transaction()` or `BEGIN` called over `SingleTripPgClient`                                   | Express the atomic work in one statement or one `session.mutate({ guards, steps })` plan. Separate compiled stages cannot roll back together.                                                 |
| `GuardRejectedError`                   | A required guard returned no rows and the operation rejected or `session.unwrap(...)` threw.     | Inspect `failedGuards` and handle the denied outcome. Check the [HTTP mapping](./auth-and-middleware.md#mapping-failed-guards-to-http-status-codes-sessionunwrap--defaultguardfailuremapper). |
