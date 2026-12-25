---
name: singletrip-debug
description: >-
  Diagnose and fix singletrip 1-RTT round-trip budget errors, @fused / "use singletrip"
  AST compiler barriers, V3 source map mappings, and generated PostgreSQL CTE or JSON
  envelope SQL. Use whenever debugging UnfusableBarrierError, RoundTripBudgetExceededError,
  UntransformedFuseError, GuardRejectedError, unexpected query counts, or inspecting
  session.inspectPlan() output, compiled singletrip code and SQL plans.
---

# Debugging `singletrip` Fused Queries, Source Maps, & 1-RTT Budgets

Follow this workflow to inspect what `singletrip/compiler` and `singletrip/pg` emit and resolve round-trip or fusion errors without weakening the 1-RTT architecture unnecessarily.

## Inspect the request first

1. After the relevant promises settle, read `session.inspectPlan()` on the original request session. It issues no SQL. Check `attempts`, `omittedAttempts` and the current allowance. At most 64 attempts are retained. The [runtime inspector](../../../docs/debugging-and-sourcemaps.md#inspect-a-request) explains the fields.
2. For each attempt, map the zero-based `optimizations[].operations` indexes to its `operations` list, including guards. Check `source`, `status`, `failedGuards`, `trip` and `diagnostic.hint`. Null trips consumed no allowance. A failed operation may have committed before result decoding failed. Never blindly retry writes.
3. Keep labels and snapshots private. Avoid recording bind values or rows. A plan records selected work and cannot establish which steps actually ran. Confirm persisted state, outcomes and wire counts on disposable PostgreSQL. For runtime-only calls skip the compiler section.
4. For a suspected optimizer regression compare native, disabled and enabled behavior. In a checkout run `npm test -- tests/integration/optimizer-seeded-equivalence.test.ts tests/integration/optimizer-pushdown-equivalence.test.ts`. Keep a failing seed as a reproducer. Consult the [semantic contract](../../../docs/semantic-contract.md) before relying on batching details.

## 1. Inspect `@fused` / `"use singletrip"` Compilation & V3 Source Maps

Run the bundled inspection script against any `.ts` or `.js` file containing `@fused` or `"use singletrip"`:

```bash
node .agents/skills/singletrip-debug/scripts/inspect-fused.mjs <path/to/file.ts>
```

- **If compilation fails with `UnfusableBarrierError`:** Read the printed `location` (`file:line`) and consult [error-playbook.md](./references/error-playbook.md) to identify the failing call. Only mark a helper `/* @singletrip-replayable */` if it is safe to invoke twice. Move effects outside fusion or use `/* @singletrip-barrier */` and set `maxStages` for the database stages.
- **If compilation succeeds:** Verify:
  - `hasWrites: true` is present whenever the method mutates data (ensuring preceding `if (...) throw/return` blocks lower into `__st.registerGuard(...)` SQL CTE guards).
  - Post-`await` pure JavaScript formatting/loops sit _below_ `if (__st.isCapturing) { return undefined as never; }` so they only execute on hydrated replay rows.
  - Decoded V3 source-map lines map `throw` / `await` statements back to their exact 1-based original lines.

### Check dynamic paths

- Look for `__stAssertStandalone` before input selection and `__st.batchInputs` inside a memo for a bounded batch. Test a literal exit and an empty array (normally zero trips), both input arms and a batch of duplicate keys (one trip when reading). Sparse arrays and more than 100 items must fail before dispatch.
- For a database-dependent decision, inspect `__st.branch` and `_st_read_branch`. Compare the selected path with replay, including empty results, identical SQL, a missing first row and later rows matching the predicate. Check SQL ordering and default driver types.
- Trace `__st.choose`, `__st.count` and `__st.arithmetic` to complete raw parameters. Test zero, one and several rows. Verify persisted state independently of the return value. Never treat a sampled loop count or a conditional opaque query as a safe zero-trip plan.

## 2. Capture & Inspect Generated PostgreSQL SQL + `EXPLAIN ANALYZE`

1. Compare `session.metrics()` with a dispatch counter. If exact SQL is needed, use a test-only recorder on a disposable database with synthetic inputs.
2. Locate provenance markers in the captured SQL:
   - `/* singletrip:fuse <file>:<line> */` identifies the originating `@fused` method.
   - `"_st_g0_L<line>"` identifies the exact `if (...)` guard line in TypeScript.
   - `"_st_shared_r*"` confirms Pass 2 guard-from-read CTE sharing.
   - `WHERE "table"."pk" = ANY($1)` confirms Pass 3 PK point-lookup coalescing.
3. Run `EXPLAIN (ANALYZE, FORMAT JSON)` against a disposable PostgreSQL 16 container when verifying index seeks, `One-Time Filter` write gating (`Actual Loops: 0` on failed guards), or Pass 4 partition pruning.

### Diagnose runtime read guards

A supported direct or batched read automatically includes pending context guards. Expect a `read-fused` trip even for a single protected query. Check for ordered `guard:…` labels before read labels and SQL `CASE` gates. Denial throws `GuardRejectedError` and skips row decoding. A route using `readWithGuards` or `verifyContextGuards` receives an explicit outcome. See [the read guard checklist](./references/error-playbook.md#automatic-read-guards).

### Diagnose runtime write batches

For a write-only endpoint, trace `addContextGuard` through the same request session. A supported direct write automatically runs pending checks even without batching or `@fused`. Expect zero trips at registration, then one trip with `guard:…` labels before `mutate:…`. A denial throws `GuardRejectedError` for every caller in the statement. A zero-trip rejection points to validation, a changed guard or the budget. Recheck the emitted SQL before changing the plan.

For multiple concurrent writes, check for `sessionOptions: { batchIndependentWrites: true }` on the request session. It applies outside fusion. Look for one `mutation-plan` trip with a label per caller. Check the actual emitted SQL and whether all writes reached the same session in one window. See [the write batch checklist](./references/error-playbook.md#automatic-write-batches). A mixed window requires both `batchIndependentWrites: true` and `allowPreWriteSnapshotReads: true`. A snapshot read sees the pre-write state in either submission order. Use `RETURNING` for changes and `session.mutate` for fixed membership or route-specific checks. A parser error can follow a committed statement. Verify database state before retrying.

## 3. Resolve Errors Conservatively

Consult [error-playbook.md](./references/error-playbook.md) for specific error classes (`RoundTripBudgetExceededError`, `UnfusableBarrierError`, `UntransformedFuseError`, `InteractiveTransactionForbiddenError`, `GuardRejectedError`).

**Hard Guardrails:**

- Never bypass `maxRoundTrips: 1` globally when `Promise.all`, `CoalescingRepository`, `session.mutate`, or `@fused` can keep the endpoint in `1 RTT`.
- Authorize extra stages only for an identified dependency such as a JavaScript-only decision, an intervening external action or a fresh snapshot after a write. Keep additional budget scoped and documented. A larger budget cannot make an unsafe replay valid.
