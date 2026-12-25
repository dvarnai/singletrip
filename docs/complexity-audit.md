# Complexity audit

Use this contributor guide when extending the scheduler, PostgreSQL connector or compiler. For application code, start with [organizing a request](./eliminating-waterfalls.md#organize-a-request). The [architecture guide](./architecture.md#following-a-request) maps each dispatch path to its implementation and tests.

## Reproduce the audit

Run these commands from a checkout with the locked development dependencies.

```sh
npm run audit:complexity
npm run --silent audit:complexity -- --json --top 20
```

The read-only report ranks production modules by meaningful lines and functions by ESLint cyclomatic complexity. It uses the architecture check's convention for counting lines and ESLint's TypeScript parser and complexity rule. ESLint counts field initializers and static blocks as implicit functions. Locations are one-based. A parse error or unknown diagnostic format fails the report. Run `npm run quality` to enforce the limits.

## Module responsibilities and complexity

The snapshot covers 292 production modules and 1,437 functions. Eight functions reached the complexity limit of 20. Rerun the report before planning changes.

| Module                                     | Meaningful lines | Highest complexity | Decision                                                                                                                                                       |
| ------------------------------------------ | ---------------: | -----------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/active-fuse-plan-session.ts`         |              373 |                 18 | Keep one owner for the order of capture and replay. Keep branch state separate and record duplicate labels and leader IDs without retaining extra rows.        |
| `compiler/database-receiver.ts`            |              370 |                 20 | Keep the strict receiver checks. Extract binding or type resolution before adding another receiver form. Require positive and shadowed-binding tests together. |
| `connectors/pg/pg-simple-select-parser.ts` |              370 |                 20 | Keep the SQL subset small. Unsupported forms can decline a rewrite. Isolate predicate parsing before broadening it and compare with native PostgreSQL.         |
| `core/single-trip-coordinator.ts`          |              358 |                 15 | Delegate mutation and compiled dispatch to `plan-execution.ts`. Keep scope selection, leases and scheduling on the coordinator.                                |
| `connectors/pg/postgres-connector.ts`      |              354 |                 19 | Keep the mapping from reduced queries to logical calls in `pg-read-plan-reporter.ts`. Verify positions after every reduction.                                  |

The coordinator owns scheduling, leases and budget scopes. `plan-execution.ts` handles mutations and compiled stages. The read path uses `read-batch-execution.ts` for dispatch and `canonical-row-remapper.ts` for row projection. See [Following a request](./architecture.md#following-a-request).

The other functions at the ceiling are in `fusion-targets.ts`, `direct-query.ts`, `input-batch-values.ts` and `fuse-guard-builders.ts`. Keep target discovery, query recognition, input validation and guard construction separate. For the next change in each, extract the relevant case with tests that show rejected inputs still fail. Moving branches solely to lower a score would make the safety proof harder to follow.

## Where to make changes

- **One scheduler and one budget.** The scheduler decides which callers can share work. The budget decides whether their combined dispatch is permitted. A second scheduler for ORM calls would split both the request guard and allowance.
- **Inspection.** Bound the history to 64 attempts per session. Recording labels and index lists costs memory proportional to the operations in those attempts. Snapshot copying happens on demand. The history does not retain rows, parameter payloads or exceptions. Keep generated SQL capture outside this API.
- **Four optimizer passes.** Keep exact sharing and primary-key routing behind independent switches. Limit guard reuse with extra predicates to proven primary-key reads. Limit composite-key propagation to proved read dependencies. The seeded [equivalence suite](./batch-query-optimizer.md#how-to-verify-a-rewrite) covers cases where a limited read or a nullable foreign key would change the result. A missed optimization costs work. An unsound rewrite changes application results.
- **Application surface.** Prefer the [small runtime session view](./semantic-contract.md#the-session-api) and explicit opt-ins. Adapter authors can use the low-level exports. Avoid another runtime wrapper, global optimizer state or implicit retries.
- **Compiler.** Keep it optional. Only adopt capture and replay for a dependency that is awkward to express as a join, explicit guard or one mutation. Verify estimated stages, actual wire calls and denied paths separately.
