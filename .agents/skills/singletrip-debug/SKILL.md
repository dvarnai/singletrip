---
name: singletrip-debug
description: >-
  Diagnose SingleTrip runtime batching, guard failures, execution plans, unexpected
  trip counts and budget errors. Also covers optional @fused compiler barriers,
  replay safety, generated SQL, source maps and untransformed workflows.
---

# Debugging SingleTrip requests

Begin with the request session. Use the [decision table](../../../docs/semantic-contract.md#the-session-api) to check which behavior is automatic and which requires an explicit plan or opt-in. The compiler is optional. Runtime batching works without a decorator or plugin.

## Inspect the request first

1. After the relevant promises settle, read `session.inspectPlan()` on the original request session. It issues no SQL. Check `attempts`, `omittedAttempts` and the current allowance. At most 64 attempts are retained. The [runtime inspector](../../../docs/debugging-and-sourcemaps.md#inspect-a-request) explains the fields.
2. For each attempt, map the zero-based `optimizations[].operations` indexes to its `operations` list, including guards. Check `source`, `status`, `failedGuards`, `trip` and `diagnostic.hint`. Null trips consumed no allowance. A failed operation may have committed before result decoding failed. Never blindly retry writes.
3. Keep labels and snapshots private. Avoid recording bind values or rows. A plan records selected work and cannot establish which steps actually ran. Confirm persisted state, outcomes and wire counts on disposable PostgreSQL. For runtime-only calls skip the compiler section.
4. For a suspected optimizer regression compare native, disabled and enabled behavior. In a checkout run `npm test -- tests/integration/optimizer-seeded-equivalence.test.ts tests/integration/optimizer-pushdown-equivalence.test.ts`. Keep a failing seed as a reproducer. Consult the [semantic contract](../../../docs/semantic-contract.md) before relying on batching details.

## Diagnose runtime behavior

A `read-fused` metrics entry can describe ordinary runtime batching. A `mutation-plan` entry can describe a single direct write. Check `attempt.source` for `reads`, `writes`, `mutation`, `driver` or `fused`. Only `fused` denotes a compiled dispatch.

### Diagnose a second trip

Find the first charged trip and the next attempted operation. Start independent reads together before awaiting a result. For dependencies, use a join, subquery, SQL predicate, context guard or explicit mutation plan. Use `RETURNING` to observe changed rows. If the operation requires an external decision or a fresh snapshot, authorize that follow-up with `session.withAdditionalBudget`. A decorator alone cannot resolve a budget error.

### Diagnose runtime read guards

A supported direct or batched read automatically includes pending context guards. Expect a `read-fused` trip even for a single protected query. Check for ordered `guard:…` labels before read labels and SQL `CASE` gates. Denial throws `GuardRejectedError` and skips row decoding. A route using `readWithGuards` or `verifyContextGuards` receives an explicit outcome. See [the read guard checklist](./references/error-playbook.md#automatic-read-guards).

### Diagnose runtime write batches

For a write-only endpoint, trace `addContextGuard` through the same request session. A supported direct write automatically runs pending checks even without batching or `@fused`. Expect zero trips at registration, then one trip with `guard:…` labels before `mutate:…`. A denial throws `GuardRejectedError` for every caller in the statement. A zero-trip rejection points to validation, a changed guard or the budget. Recheck the emitted SQL before changing the plan.

For multiple concurrent writes, check for `sessionOptions: { batchIndependentWrites: true }` on the request session. It applies outside fusion. Look for one `mutation-plan` trip with a label per caller. Check the actual emitted SQL and whether all writes reached the same session in one window. See [the write batch checklist](./references/error-playbook.md#automatic-write-batches). A mixed window requires both `batchIndependentWrites: true` and `allowPreWriteSnapshotReads: true`. A snapshot read sees the pre-write state in either submission order. Use `RETURNING` for changes and `session.mutate` for fixed membership or route-specific checks. A parser error can follow a committed statement. Verify database state before retrying.

## Resolve errors conservatively

Consult [error-playbook.md](./references/error-playbook.md) for specific error classes (`RoundTripBudgetExceededError`, `UnfusableBarrierError`, `UntransformedFuseError`, `InteractiveTransactionForbiddenError`, `GuardRejectedError`).

Keep the following safety rules in force.

- Preserve the one-trip default. Change the call structure when the same result can be obtained safely in one trip.
- Authorize extra stages only for an identified dependency such as a JavaScript-only decision, an intervening external action or a fresh snapshot after a write. Keep additional budget scoped and documented. A larger budget cannot make an unsafe replay valid.

## Check the generated SQL

1. Compare `session.metrics()` with a dispatch counter. If exact SQL is needed, use a test-only recorder on a disposable database with synthetic inputs.
2. Use the plan to identify the relevant SQL. The first two markers below appear only with compiler-assisted fusion.
   - `/* singletrip:fuse <file>:<line> */` identifies the originating `@fused` method.
   - `"_st_g0_L<line>"` identifies the exact `if (...)` guard line in TypeScript.
   - `"_st_shared_r*"` confirms Pass 2 guard-from-read CTE sharing.
   - `WHERE "table"."pk" = ANY($1)` can indicate primary-key coalescing. Confirm it in `attempt.optimizations`.
3. Run `EXPLAIN (ANALYZE, FORMAT JSON)` against a disposable PostgreSQL 16 container when verifying index seeks, `One-Time Filter` write gating (`Actual Loops: 0` on failed guards), or Pass 4 partition pruning.

## Optional experimental compiler diagnostics

Use this section when debugging `@fused` or `"use singletrip"`. Check the build report even if the request has no runtime attempt. A compilation failure can occur before any session exists.

Run the bundled inspection script against any `.ts` or `.js` file containing `@fused` or `"use singletrip"`:

```bash
node .agents/skills/singletrip-debug/scripts/inspect-fused.mjs <path/to/file.ts>
```

- **If compilation fails with `UnfusableBarrierError`:** Read the printed `location` (`file:line`) and consult [error-playbook.md](./references/error-playbook.md) to identify the failing call. Use `@replayable` or the comment fallback only if it is safe to invoke twice. Move effects outside fusion or use `/* @singletrip-barrier */` and set `maxStages` for the database stages.
- **If compilation succeeds:** Verify:
  - `hasWrites: true` is present whenever the method mutates data (ensuring preceding `if (...) throw/return` blocks lower into `__st.registerGuard(...)` SQL CTE guards).
  - Post-`await` pure JavaScript formatting/loops sit _below_ `if (__st.isCapturing) { return undefined as never; }` so they only execute on hydrated replay rows.
  - Decoded V3 source-map lines map `throw` / `await` statements back to their exact 1-based original lines.

### Check dynamic paths

- Look for `__stAssertStandalone` before input selection and `__st.batchInputs` inside a memo for a bounded batch. Test a literal exit and an empty array (normally zero trips), both input arms and a batch of duplicate keys (one trip when reading). Sparse arrays and more than 100 items must fail before dispatch.
- For a database-dependent decision, inspect `__st.branch` and `_st_read_branch`. Compare the selected path with replay, including empty results, identical SQL, a missing first row and later rows matching the predicate. Check SQL ordering and default driver types.
- Trace `__st.choose`, `__st.count` and `__st.arithmetic` to complete raw parameters. Test zero, one and several rows. Verify persisted state independently of the return value. Never treat a sampled loop count or a conditional opaque query as a safe zero-trip plan.
