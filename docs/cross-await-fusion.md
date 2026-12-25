# Optional compiler-assisted cross-`await` fusion

Use experimental `@fused` when keeping a sequence of dependent repository calls in JavaScript makes the code clearer. For example, a project lookup returns the team ID that a second lookup needs. The compiler can turn both calls into **one PostgreSQL statement** while keeping the two `await` expressions.

Start with [ordinary runtime patterns](./eliminating-waterfalls.md). Independent reads can start together, and a [join or subquery](./eliminating-waterfalls.md#dependent-lookups) can often express a dependency directly. A request guard or a [mutation plan](./mutations-and-guarded-ctes.md) can authorize a write in one trip. These paths need no transform.

- **Get started** with [dependent reads](#two-dependent-reads-in-one-trip), [compiler setup](#compiler-setup) and [the opt-in rules](#which-functions-are-compiled).
- **Plan a workflow** with [guarded writes](#guards-before-writes), [repositories](#organize-repositories-and-effects), [stage boundaries](#when-another-stage-is-necessary) and [branches or loops](#dynamic-control-flow).
- **Use a query builder** with [Kysely](#kysely-in-a-route) or [Drizzle](#drizzle-with-a-repository).
- **Check the details** in the [replay rules](#replay-reference), [generated SQL](#how-the-sql-works) and [debugging guide](./debugging-and-sourcemaps.md#compilation-report).

## Two dependent reads in one trip

Create the request session in the caller. Use a typed `PgSingleTripSession` or `SingleTripPgClient` for raw SQL. Put `"use singletrip"` first in an async function, or use `@fused` on an async method. Both require the [transform](#compiler-setup).

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function loadProjectTeam(session: PgSingleTripSession, projectId: string) {
  "use singletrip";
  const [project] = (
    await session.db.query<{ team_id: string }>(
      "SELECT team_id FROM projects WHERE id = $1",
      [projectId],
    )
  ).rows;
  if (!project) {
    return null;
  }
  const team = await session.db.query<{ name: string }>(
    "SELECT name FROM teams WHERE id = $1",
    [project.team_id],
  );
  return team.rows[0] ?? null;
}
```

Here `project.team_id` becomes a reference to the first result inside SQL. The method returns `null` if the project or team is missing. Both the success and missing-project paths cost one trip. The compiler can plan a later read even if the caller returns early, so keep reads free of effects.

A **stage** groups the database calls that can share a statement and a snapshot. The runtime first captures the queries using placeholders for results, sends one statement and then replays JavaScript with real rows. **Application code can run twice.** Keep HTTP responses, logging, notifications and updates to shared state outside this function.

Wait for the compiled call to finish before starting unrelated queries on its session. During capture or replay, calls from outside the active workflow fail with `UnfusableBarrierError`. Helpers invoked inside the workflow still join its stage.

## Compiler setup

Install the optional TypeScript peer (5.7.2 or later) wherever the transform runs. Choose one integration and run it before erasing types, decorators and comment markers.

### Node.js without a bundler

For Node.js 22.15 or later on 22.x, or 23.5 or later, install TypeScript in the deployed process and load the hook before your application.

```sh
npm install typescript
node --import singletrip/register src/server.ts
```

`singletrip/register` uses `module.registerHooks` to transform opted-in modules on import and transpile TypeScript decorators. To configure hooks programmatically, call `registerSingleTripHooks` from `singletrip/compiler` before importing the application.

### Vite and Vitest

```ts
import { singleTripVitePlugin } from "singletrip/compiler";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [singleTripVitePlugin()],
});
```

### esbuild and Cloudflare Workers

Use `singleTripEsbuildPlugin` when bundling your entrypoint. Deploy the transformed output.

```ts
import { build } from "esbuild";
import { singleTripEsbuildPlugin } from "singletrip/compiler";

await build({
  entryPoints: ["src/worker.ts"],
  bundle: true,
  format: "esm",
  outfile: "dist/worker.js",
  plugins: [singleTripEsbuildPlugin()],
});
```

### Rollup and custom builds

`singletrip/compiler` also exports `singleTripRollupPlugin(options)` for Rollup pipelines and `transformSingleTripFused(code, options)` for custom build scripts. Pass the real source path as `fileName` for custom transforms.

### Which functions are compiled?

- A method decorator selects that async method. A class decorator covers its async methods and directly initialized async fields, including arrows. Under a class or module opt-in, a concise async arrow can return a recognized query directly, with or without `await`. Use a block for other expressions, including a `Promise.all` batch. For just one field, put the directive in the block. The Stage 3 decorator itself belongs on a method or class.
- A directive must be the **first statement** of the module or function body. Local directives work in async declarations, expressions, arrows and object methods. A module directive selects top-level functions, async bindings, class members, directly assigned object methods and default exports. Give an inline callback its own directive. Declare collaborating workflows separately so the compiler can patch each body independently.
- Class and module opt-ins leave synchronous helpers alone. A method marked `@barrier` or `@replayable` stays a helper under inherited fusion. Explicit opt-ins on synchronous methods, generators, missing implementations or unsupported declarations fail. A module or class opt-in with no async targets also fails.
- Use `"use singletrip: maxStages=2"` or `@fused({ maxStages: 2 })` for an explicit stage limit. Use a positive integer literal. Spreads, dynamic options, conflicting limits, misplaced or malformed directives and nested opt-ins produce an error at the original file and line.
- Import `fused` as a runtime value. A type-only import or re-export cannot supply the decorator. Check the source path and project mappings if a local import fails to resolve. An unrelated package’s decorator does not opt a function in.
- These checks apply to source that reaches the transform. Files excluded by the bundler or loader, stripped decorators, or a missing plugin can prevent compilation. Directives and class field arrows have no independent runtime fallback. Audit entrypoints with the [compilation report](./debugging-and-sourcemaps.md#compilation-report) and verify actual trips in tests.

Without the transform, `"use singletrip"` has no effect and an untransformed `@fused` method throws `UntransformedFuseError` by default. The explicit `@fused({ untransformed: "staged", maxStages: 3 })` fallback runs the original method with additional trip allowance. Sequential queries can then make separate database calls.

### Verify the workflow

1. Check the [compilation report](./debugging-and-sourcemaps.md#compilation-report) for the intended function, `status: "fused"` and the expected stage count. Compare the standalone report with the actual build.
2. Run the workflow against PostgreSQL. [Inspect the request](./debugging-and-sourcemaps.md#inspect-a-request) after settlement. For `loadProjectTeam` expect one attempt with `source: "fused"` and `trip: 1`. Confirm the driver received one call.
3. Exercise missing rows, denied access and zero-row updates. Check stored data and side effects independently. Even a completed database dispatch can be followed by a replay error.

## Plan a guarded write

Put the workflow in one outer function. Pass it the session, verified request inputs and any repositories that share that session. Arrange the work in this order.

1. Read the rows needed for the decision. Pass projected fields directly into later predicates.
2. Check missing rows, permissions and other preconditions before the first write.
3. Put concurrency-sensitive conditions in the write itself. Use `RETURNING` to get changed values. A sibling scan sees the pre-write snapshot.
4. Check whether a row changed before returning success or triggering external work. A zero-row write does **not** cancel sibling writes. If a second change depends on the first actually succeeding, use [a standalone SQL statement that consumes the first write's `RETURNING` rows](./mutations-and-guarded-ctes.md#when-one-write-depends-on-another).

### Do I need `session.mutate` inside `@fused`?

Use ordinary supported queries on the same session. The compiler translates supported early exits into SQL guards before writes. Pending context guards join the plan automatically. The [inventory example](#organize-repositories-and-effects) uses a direct `UPDATE`.

Use `session.mutate({ guards, steps })` inside a compiled workflow if you already have named checks and steps. SingleTrip captures it as a write in the current stage. Put its guards before the first write because they apply to the entire stage. A rejected mutation replays as `{ ok: false, failedGuards: [...] }` with the guard name. A failed context guard throws `GuardRejectedError`.

[Automatic write batching](./mutations-and-guarded-ctes.md#automatic-batching-of-independent-writes) and [pre-write snapshot reads](./eliminating-waterfalls.md#read-the-pre-write-snapshot) are separate runtime options. They have no effect on replay checks.

### Guards before writes

Put a top-level `if` with a direct `return` or `throw` before the first write. During capture, a read supplies a symbolic row. A comparison performed on that placeholder can have a different JavaScript value from the comparison on the real row. SingleTrip tracks the original expression and emits a SQL guard for supported checks.

| Condition                       | How to keep it in one trip                                                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing row or disabled boolean | Check `if (!account)` first, then `if (!account.active)`. A destructured or renamed field also works.                                                                                                      |
| A decision saved in a local     | Use a `const` comparison such as `const closed = account.state === "closed"` followed by `if (closed) return null`. Combine supported comparisons with `!`, `&&` and `\|\|`.                               |
| Empty or nonempty results       | Keep a reference to the raw result or rows. Checks such as `r.rowCount < 1`, `rows.length === 0` or `rows.length >= 1` use SQL existence tests. An alias like `const { length } = rows` retains that link. |
| A specific number of rows       | Project `COUNT(*)::int AS n` in the query and compare the returned field. Capture cannot infer the actual list length from its symbolic row.                                                               |

If the compiler cannot preserve the check in SQL, the default one-stage plan fails. For example, an arbitrary helper applied to a field, a mutable decision or a count destructured directly from an unnamed result can require real rows. Use `maxStages: 2` to hydrate the read, evaluate the guard and dispatch the write only if allowed. A denial then costs one trip and success costs two. Push concurrency-sensitive predicates into the write itself. A separate read can become stale before the next stage.

A check after a write runs in JavaScript on the returned rows. It cannot undo that write. A subsequent query needs another stage. Keep such checks in the outer workflow.

## Organize repositories and effects

Keep each repository method small enough to inspect. Let the service combine calls, decide what permits a write and control effects. In this example the compiler infers the stock lookup and the update from their implementations. The service uses `@fused` on one method and `@barrier` on the notification.

```ts
import { barrier, fused } from "singletrip";
import type { PgSingleTripSession } from "singletrip/pg";

class Inventory {
  constructor(private readonly request: PgSingleTripSession) {}

  stock(id: string) {
    return this.request.db.query<{ available: number }>(
      "SELECT available FROM stock WHERE id = $1",
      [id],
    );
  }

  async claim(id: string) {
    const changed = await this.request.db.query<{ id: string }>(
      "UPDATE stock SET available = available - 1 WHERE id = $1 AND available > 0 RETURNING id",
      [id],
    );
    return changed.rows;
  }
}

class ReservationWorkflow {
  constructor(
    private readonly inventory: Inventory,
    private readonly notify: (id: string) => Promise<void>,
  ) {}

  @barrier
  async confirm(rows: readonly { id: string }[]) {
    if (rows[0]) {
      await this.notify(rows[0].id);
    }
  }

  @fused
  async reserve(id: string) {
    const before = await this.inventory.stock(id);
    const changed = await this.inventory.claim(id);
    await this.confirm(changed);
    return { before: before.rows, changed };
  }
}
```

The stock lookup and conditional update take one trip. The `before` row describes the snapshot. The returned `changed` rows determine whether to send a notification. If only success matters, omit the lookup and run the conditional `UPDATE … RETURNING` directly on an ordinary session.

A notification failure happens after the database statement. A retry can invoke it again. Use an idempotency key or a transactional outbox when delivery matters.

### What the compiler can infer

The compiler inspects the full body of a visible concrete method. A method can return a recognized query directly, await several unconditional reads, or perform one write and return its result. The inventory update above uses a local variable and returns `changed.rows`. Its caller still gets write guards, snapshot checks and barrier checks. Supported receivers include `this.request.db` on a typed `PgSingleTripSession` or `DrizzlePgSession`.

- A method can delegate to another visible query method. The compiler follows the chain and checks each body. A literal `Promise.all([this.stock(), this.prices()])` can combine reads and return the tuple. Recursive delegation, mixed reads and writes, and multiple writes in a single wrapper stop inference. Expose those operations to the workflow.
- A simple Kysely chain can end with `.execute()` or `.executeTakeFirst()`. Use literal selections, data values and simple predicates. Keep expression-builder callbacks in the outer workflow where the compiler can inspect the bindings.
- Use `const` for query text, receiver aliases, parameters and intermediate results. You can destructure `const { rows: [member] } = await db.query(...)` and pass `member?.org_id` into a later read. Use a unique lookup or a deterministic `ORDER BY … LIMIT 1` for a scalar dependency. Pass raw query parameters as an array literal or a local `const` array so the second argument is distinguishable from a callback.
- Return a row, a column, a simple result object or an array of one column such as `rows.map(row => row.id)`. The compiler tracks direct column projections from known query results. For a boolean projection, `if (!enabled)` tests the actual value. Use explicit comparisons for text and numeric columns. For a known list, `if (ids.length === 0) return null` can guard a write in SQL. Other lengths, ambiguous projections and list truthiness require a separate stage before a write.
- Default arguments, branching, unknown callbacks, dynamic indices, conversions and constructing a session inside a method stop inference. Use plain data fields. Move getters and callback work outside capture when they can have effects.

A SQL-looking method name alone grants no permission. Calling a plain driver, sending mail or changing application state during capture can have lasting effects. Keep these out of replayable helpers. The compiler relies on accurate runtime types, ordinary data properties and the implementation it can see. Avoid side-effecting getters, proxies and runtime substitutions.

### When to declare a method

**Unverified calls fail compilation.** If the compiler cannot establish that a call is safe to replay, `transformSingleTripFused` throws `UnfusableBarrierError` with the original file and one-based source line. The Node preload, Vite, Rollup and esbuild enforce the same rule. A larger stage budget does not silence this error.

| Method behavior                                               | Declaration                     | Comment fallback on a call                          |
| ------------------------------------------------------------- | ------------------------------- | --------------------------------------------------- |
| Recognized query or inferred repository method                | None                            | None                                                |
| Deterministic helper or audited repository read               | `@replayable`                   | `/* @singletrip-replayable */`                      |
| Audited helper that captures mutations                        | `@replayable({ writes: true })` | `/* @singletrip-replayable write */`                |
| Network, logging or another effect outside capture and replay | `@barrier`                      | `/* @singletrip-barrier */` on a separate statement |

Import Stage 3 decorators from `singletrip`. Use an explicit contract only after auditing the helper, its callbacks, constructors and nested calls. A replayable declaration allows the JavaScript to run twice. It cannot make a database-dependent decision safe during capture. See the [replay reference](#replay-reference) for receiver types and declaration rules.

### Comment fallback

```ts
import type { PgSingleTripSession } from "singletrip/pg";

async function loadLabel(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const label = await /* @singletrip-replayable */ formatId(id);
  const result = await session.db.query("SELECT name FROM projects WHERE id = $1", [id]);
  return { label, rows: result.rows };
}
```

Here `formatId` must be safe to repeat and must accept its inputs in both passes. The marker is a promise from the author. It neither caches a result nor proves purity. It can also precede `await` or a statement whose sole expression or single initializer is that call. Only an exact block comment counts. Preserve comments until the transform has run.

A marker on `wrap(send())` only covers `wrap`. The compiler still checks `send()`. It checks ordinary synchronous statements, implicit returns, arrow bodies, template tags and arguments inside database calls and `Promise.all`. Avoid broad annotations. Prefer extracting effects from the function.

## When another stage is necessary

The default is one stage and one trip. Set `@fused({ maxStages: 2 })` or `"use singletrip: maxStages=2"` on the outer workflow only when a dependency requires it. This is a ceiling. A later stage uses a separate statement and snapshot, so a later failure cannot undo an earlier commit.

| Dependency                                                   | How to handle it                                                                      | Database trips                           |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------- | ---------------------------------------- |
| A SQL-compatible guard controls a mutation                   | Keep the guard above the write.                                                       | 1, including denial                      |
| A JavaScript-only decision needs actual row values           | Return the first stage's rows to JavaScript. Recheck mutable conditions on the write. | 1 if denied, 2 if the write runs         |
| A read needs to observe a change                             | Use `RETURNING` if possible. Request another stage for a fresh table scan.            | 1 with `RETURNING`, 2 with another query |
| An external service uses a row and supplies input to a write | Put a barrier between the read and write.                                             | 2 on success, plus the external call     |
| A notification follows the last query                        | Keep it in the caller or use a trailing barrier.                                      | No extra database trip                   |

A barrier before a write requires explicit stage capacity even if no query precedes the barrier. If the external action needs authorization first, [verify context guards eagerly](./auth-and-middleware.md) and check the outcome before acting.

### Run external work once

```ts
import { eq } from "drizzle-orm";
import type { DrizzlePgSession } from "singletrip/drizzle";

type AppSession = DrizzlePgSession<typeof crmSchema>;

async function renameDeal(session: AppSession, dealId: string) {
  "use singletrip: maxStages=2";
  const deal = await session.db.query.deals.findFirst({
    where: eq(deals.id, dealId),
  });
  if (!deal) throw new Error("Missing deal");

  /* @singletrip-barrier */
  const title = await makeTitle(deal.title);
  return session.db.update(deals).set({ title }).where(eq(deals.id, dealId));
}
```

The first stage loads the deal. The barrier calls `makeTitle` once when reached. If the deal is missing the workflow stops after one trip. Otherwise the second stage spends a named allowance (`fused:stage-2`). If the new title must be based on the latest value, include a version check in the `UPDATE` and handle conflicts.

Keep database work out of the barrier statement. Put the marker before the statement, immediately before `await` or between `await` and the helper. Generated code calls `assertStandaloneFusePlan` before the first statement of a workflow with a barrier or multiple stages. Nesting such a workflow inside capture or replay throws `UnfusableBarrierError` even if it uses another coordinator.

## Dynamic control flow

Start with the value that determines the next query. A JavaScript branch can run before capture when its inputs are already available. If it depends on database rows, PostgreSQL must be able to make the decision. Capture uses symbolic rows. Their apparent length, truthiness and field values cannot safely drive arbitrary JavaScript.

| What determines the query?     | Pattern                                                                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| A flag known at the start      | [Select one path](#choose-a-path-before-capture) before running SQL.                                                                     |
| A list of input IDs            | Use a set query or a [bounded input batch](#batch-independent-lookups).                                                                  |
| A value in the first result    | [Choose one terminal read](#choose-one-terminal-read-using-database-rows) or [compute a parameter in SQL](#pass-computed-values-to-sql). |
| A parent or child relationship | Use [a bounded SQL helper](#fetch-related-rows-or-follow-a-parent-chain) directly on the session.                                        |

### Choose a path before capture

Use a block-bodied workflow with a terminal `if/else`, `if` followed by a fallback return, returned ternary, or `switch` with an explicit default and a return in each case. Use input flags, literals, stable `const` aliases, strict equality, `!`, `&&` and `||`. Each arm returns a recognized query or a literal. The compiler validates all arms. The selected arm alone constructs its plan. A literal return executes no SQL.

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function listTasks(s: PgSingleTripSession, mode: string) {
  "use singletrip";
  switch (mode) {
    case "open":
      return s.db.query("SELECT id FROM tasks WHERE done = false");
    case "all":
      return s.db.query("SELECT id FROM tasks");
    default:
      return null;
  }
}
```

An input can also choose a write or skip it entirely. Move conditional opaque calls such as `if (flag) return /* @singletrip-replayable */ lookup()` outside the workflow or expose a recognized query. The marker alone cannot establish the operation or determine how many queries the call will issue. Assigning the pending result to an alias and returning it later is also rejected. Await the helper directly when the call can be unconditional.

### Batch independent lookups

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function byId(s: PgSingleTripSession, ids: readonly string[]) {
  "use singletrip";
  return Promise.all(
    ids.map((id) => s.db.query("SELECT id, title FROM tasks WHERE id = $1", [id])),
  );
}
```

The batch must be the whole database workflow. Use a typed scalar array parameter, literal list or supported immutable alias. A `for (const id of ids)` loop may await one lookup or push each result into a new local array returned immediately afterward. A simple `.rows` or `.rows[0]` projection is also supported. Each iteration must be a plain parameterized read or a visible single-read repository method. Use the item directly in the values array. Calls with custom callbacks, writes, nested loops and dependencies between iterations are outside this form.

The runtime snapshots up to 100 strings, finite numbers, booleans or bigints. Sparse arrays, accessors and custom iterators fail before dispatch. An empty list normally costs zero trips. A nonempty list uses one trip and preserves positions, including duplicate keys and missing rows. The plan can contain one read per item. Prefer `ANY($1)` or a repository batch for larger sets.

### Choose one terminal read using database rows

```ts
import type { PgSingleTripSession } from "singletrip/pg";

export async function taskList(s: PgSingleTripSession, id: string) {
  "use singletrip";
  const {
    rows: [user],
  } = await s.db.query<{ role: string }>("SELECT role FROM users WHERE id = $1", [id]);
  if (!user) return null;
  if (user.role === "owner") {
    return s.db.query("SELECT id FROM tasks WHERE owner_id = $1", [id]);
  }
  return s.db.query("SELECT id FROM assignments WHERE user_id = $1", [id]);
}
```

After straight-line reads, use a SQL-compatible guard and exactly two terminal raw `SELECT` calls with literal SQL and simple arguments. A returned ternary also works. Both descriptors are constructed during capture and both queries must be valid to plan. PostgreSQL gates their execution and replay verifies the selected path. Keep functions, locking clauses, modifying CTEs, writes, effects and callbacks out of the arms. An input switch, an input batch and a terminal SQL branch each own the outer workflow. Do not invoke them inside another captured plan.

### Pass computed values to SQL

In `s.db.query(text, [value])`, a whole parameter can use a first-row field, a SQL-compatible test selecting two literals of the same supported type (string, boolean or number), `result.rowCount`, `rows.length` or numeric `+`, `-` and `*`. For example, after checking that `row` exists, pass `[row.state === "closed" ? 0 : 1, rows.length, row.units * 2]` to a query with explicit target types. Use named row sets and immutable aliases. SQL counts the actual rows, including zero. Arithmetic uses double precision and requires non-null PostgreSQL `int2`, `int4`, `float4` or `float8` fields. Cast deliberately in the source query when appropriate. Default `pg` decoders return `numeric` and `bigint` as strings.

Use deterministic ordering when selecting a first row. Guards compare that row, even if a later row matches. Use strict comparisons and explicit null checks. SQL decisions assume the default driver representation. Keep custom type parsers and ORM conversions that change these values out of the decision. For sums, groups, exact decimal arithmetic and other aggregates, project the desired value explicitly in SQL.

The compiler rejects unsupported computations that feed subsequent SQL, including loop accumulators, arbitrary conversions and row-dependent query text. Pass a projected field directly. Whole row proxies and objects containing symbolic values cannot serve as ordinary bound data. Keep calculations in the workflow that reads the data. A replayable helper that depends on a symbolic value cannot compute an arbitrary parameter for a later stage in the same trip. Use ordinary JavaScript for final formatting once all database work has finished.

### Fetch related rows or follow a parent chain

These SQL helpers also work on an ordinary runtime session. Choosing one query for an entire set avoids per-row database calls.

Import `pgRelatedRows` or `pgAncestors` directly from `singletrip/pg` and pass the configuration to `s.db.query`. Use application-owned identifiers, a unique non-null `key` and a nonempty projection for each table. Each helper builds one bound statement and supports an optional `schema` on each table source.

```ts
import { pgAncestors, pgRelatedRows } from "singletrip/pg";

export const newestTasks = (ids: string[]) =>
  pgRelatedRows({
    parent: { table: "projects", key: "id", columns: ["id", "name"] },
    child: {
      table: "tasks",
      key: "id",
      parentKey: "project_id",
      columns: ["id", "title"],
      orderBy: [{ column: "created_at", direction: "desc" }],
    },
    parentKeys: ids,
    limitPerParent: 3,
  });

export const ancestors = (id: string) =>
  pgAncestors({
    table: "folders",
    key: "id",
    parentKey: "parent_id",
    columns: ["id", "name"],
    start: id,
    maxDepth: 12,
    maxRows: 13,
  });
```

- `pgRelatedRows` uses `LEFT JOIN LATERAL` with a limit of 1–1,000 per parent. Supply either `parentKeys` or `where: { column, value }` on the parent. Both tables support `orderBy` with `asc` or `desc`. The key breaks ties. The result is flat, with `parent_` and `child_` prefixes. A parent without matches has null child fields. Parent keys have set semantics.
- `pgAncestors` uses `WITH RECURSIVE`. Output includes `depth` and `node_` fields, starting at depth zero. It stops before revisiting a key, on a missing parent or at the first bound reached. Set `maxDepth` to 0–1,000 edges and `maxRows` to 1–1,001 rows including the start.

For [bulk writes and existing procedures](./mutations-and-guarded-ctes.md#bulk-inserts-and-stored-procedures), choose the explicit database operation. Arbitrary recursive JavaScript, an external service decision based on a row or a fresh snapshot after a write still requires redesign or a separate stage. Raising a budget alone never enables unsafe replay.

## Query builder examples

### Kysely in a route

Connect Kysely to [the request session's pool](./api.md#kysely-and-raw-sql). Keep HTTP handling and authorization setup in the caller. Assume the route has registered a guard for access to this deal and `kyselyForRequest(c)` returns the session-bound Kysely instance.

The service needs `deal.org_id` to find the balance. A direct check handles a missing deal or insufficient credit. The `UPDATE` repeats the balance condition so another request cannot spend the last credit twice. Check the actual returned row before reporting success.

```ts
import type { Kysely } from "kysely";

async function debitForRoute(kysely: Kysely<Database>, dealId: string) {
  "use singletrip";

  const deal = await kysely
    .selectFrom("deals")
    .select(["id", "org_id", "title"])
    .where("id", "=", dealId)
    .executeTakeFirst();
  if (!deal) {
    return { code: "not_found" } as const;
  }

  const org = await kysely
    .selectFrom("organizations")
    .select(["id", "credits"])
    .where("id", "=", deal.org_id)
    .executeTakeFirst();
  if (!org || org.credits < 1) {
    return { code: "insufficient_credits" } as const;
  }

  const updated = await kysely
    .updateTable("organizations")
    .set((eb) => ({ credits: eb("credits", "-", 1) }))
    .where("id", "=", org.id)
    .where("credits", ">=", 1)
    .returning(["id", "credits"])
    .executeTakeFirst();

  return { deal, updated };
}

app.post("/api/deals/:dealId/debit", async (c) => {
  const result = await debitForRoute(kyselyForRequest(c), c.req.param("dealId"));
  if ("code" in result) {
    return c.json(result, result.code === "not_found" ? 404 : 409);
  }
  if (!result.updated) return c.json({ code: "balance_changed" }, 409);
  return c.json(result);
});
```

#### Handling a variable amount

The following example is also exercised by the PostgreSQL integration suite. Validate `cost` as a positive integer before entry. The compiler can repeat the balance guard on the target row because the update references the same organization's ID. Prefer the explicit target predicate shown above in application code. Here `ok` means the guard passed. A successful debit also requires `updated` to be present.

```ts
import type { Kysely } from "kysely";

async function kyselyDebitWithDirective(
  kysely: Kysely<KyselyDb>,
  dealId: string,
  cost: number,
) {
  "use singletrip";
  const deal = await kysely
    .selectFrom("deals")
    .select(["id", "org_id", "title"])
    .where("id", "=", dealId)
    .executeTakeFirst();
  if (!deal) {
    return { ok: false as const, reason: "missing_deal" as const };
  }

  const org = await kysely
    .selectFrom("organizations")
    .select(["id", "credits"])
    .where("id", "=", deal.org_id)
    .executeTakeFirst();
  if (!org || org.credits < cost) {
    return { ok: false as const, reason: "insufficient_credits" as const };
  }

  const updated = await kysely
    .updateTable("organizations")
    .set((eb) => ({ credits: eb("credits", "-", cost) }))
    .where("id", "=", org.id)
    .returning(["id", "credits"])
    .executeTakeFirst();

  return { ok: true as const, dealTitle: deal.title, updated };
}
```

### Drizzle with a repository

In this example an audited `MemberRepository` supplies its inherited `findById` method. The service uses the returned organization ID in a second read, checks access and balance, then performs one conditional debit. Pass a trusted actor ID and a validated positive integer cost. The checks and update share a single trip.

```ts
import { and, eq, gte, sql } from "drizzle-orm";
import { fused, replayable } from "singletrip";
import { DrizzleTableRepository } from "singletrip/drizzle";
import type { DrizzlePgSession, PgMutationStepFactory } from "singletrip/drizzle";

type AppSession = DrizzlePgSession<typeof crmSchema>;
class UnauthorizedError extends Error {}
class ForbiddenError extends Error {}
class ConflictError extends Error {}

@replayable
class MemberRepository extends DrizzleTableRepository<
  typeof members,
  typeof members.id,
  AppSession["db"],
  PgMutationStepFactory
> {
  constructor(session: AppSession) {
    super({
      session,
      name: "members",
      table: members,
      idColumn: members.id,
      extractId: (row) => row.id,
    });
  }
}

@fused
export class DealCheckoutService {
  public async debitCredits(session: AppSession, actorId: string, cost: number) {
    const memberRepo = new MemberRepository(session);
    const member = await memberRepo.findById(actorId);
    if (!member) {
      throw new UnauthorizedError();
    }
    if (member.role !== "admin") {
      throw new ForbiddenError(`Role ${member.role} cannot debit credits`);
    }

    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, member.orgId),
    });
    if (!org || !org.active || org.credits < cost) {
      throw new ConflictError("Insufficient active credits");
    }

    const [updatedOrg] = await session.db
      .update(organizations)
      .set({ credits: sql`${organizations.credits} - ${cost}` })
      .where(
        and(
          eq(organizations.id, org.id),
          eq(organizations.active, true),
          gte(organizations.credits, cost),
        ),
      )
      .returning();

    return updatedOrg ?? null;
  }
}
```

Handle `null` as a failed debit, for example when a concurrent update changed the balance. If creating another row requires a successful debit, use the actual `UPDATE … RETURNING` result as the source of the insert in one SQL statement. A shared guard alone cannot express that dependency.

## Replay reference

### Raw SQL and parameter binding

Keep SQL text in a literal or a `const` string. The compiler follows string aliases and recognizes a plain `{ text, values }` configuration when the object stays local and is only passed to query calls. A mutable, shared or dynamically assembled configuration is treated as a possible write. Use the promise overload of `query`. Pass parameters as an array literal, a local array or a clearly typed array or tuple. A driver callback could run during both passes.

On a session-bound Drizzle database, direct ``db.execute(sql`SELECT 1 AS n`)`` also preserves the raw result’s `rows` and `rowCount`. Import `sql` from `drizzle-orm`. Only a complete static template is inferred for `execute`. An interpolation could introduce an arbitrary SQL fragment. Prefer parameterized raw `query` or a typed builder when inputs vary.

### Receiver types and session discovery

Pass the real source path or file URL as `fileName` in custom transforms. The resolver uses the entry file’s nearest `tsconfig.json`, including local `extends`, `baseUrl` and `paths`. It follows named, default, namespace and unambiguous star re-exports in project TypeScript sources. It reads only the requested modules without evaluating them. Aliases used at runtime still need a matching resolver in your bundler or Node setup.

A typed dependency object can carry a concrete repository or session through an interface, type literal, constructor property or nested destructuring. For example, with `interface Services { readonly stock: Inventory }`, a parameter `{ stock }: Services` lets the compiler inspect `stock.claim(id)`. Inherited fields, concrete or default generic arguments, unshadowed `Readonly<T>` and literal keys such as `services["stock"].claim(id)` are supported when the receiver is unambiguous. A dynamic key, competing base declarations or a method signature alone cannot establish the implementation. Keep fields as plain data properties. Ambiguous star exports, unresolved cycles, getters, declaration-only classes and computed fields cannot establish a trusted origin.

| Declaration                                                                             | Supported use                                                                                                                                                 |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PgSingleTripSession` or `SingleTripPgClient` from `singletrip/pg`                      | `request.db.query(...)` or `client.query(...)`                                                                                                                |
| `DrizzlePgSession` from `singletrip/drizzle`                                            | `request.db.select()`, relational lookups and mutation builders                                                                                               |
| `Kysely` from `kysely`                                                                  | Query builders on a Kysely instance wired to the session's pool                                                                                               |
| `SingleTripSession<TDb>` from `singletrip`                                              | `mutate(plan)` and the operations of a recognized `TDb`                                                                                                       |
| `NodePgDatabase` from `drizzle-orm/node-postgres` and `PgPoolLike` from `singletrip/pg` | Inject the session's database or its `asPgPool()` facade. The generated `FuseRuntimeHelper.requireBound` check rejects unbound clients before the query runs. |

Create the session outside fusion. The compiler traces `const` results of `createPgSession`, `createDrizzlePgSession` and `withDrizzle`, plus `.session` on managed results of `openPgPoolSession`, `openDrizzlePgPoolSession` and `openHyperdriveSession`. The resolver skips dependency implementations in `node_modules` and declaration files. Plain JavaScript parameters, union types, casts, unrelated packages and local lookalikes cannot establish origin. Run the transform before stripping types and comments. Keep types accurate and plain driver calls outside fusion.

The runtime uses `tryDiscoverFuseCoordinator` and `discoverFuseCoordinator` to locate a `SingleTripCoordinator`. It checks direct arguments, their immediate properties and up to three levels of properties on `this`. A session, session-bound database handle or injected repository can supply the coordinator. A private field or route-local session can bind it lazily on the first query through `AsyncLocalStorage`. The compiler still needs a recognized receiver type.

**Nested services.** An inner straight-line method on the same coordinator can join the outer plan when it has a single stage and no barrier. Forward row fields unchanged. Computing on a symbolic argument in a nested plan fails before dispatch. Keep default parameters, rest arguments, array destructuring, dynamic keys and destructured counts on the outer workflow. Declare the method replayable after auditing it, or mark the call site, for example `await /* @singletrip-replayable */ this.members.load(session, id)`. The compiler cannot infer the effects of another service.

### Declaring a helper

- `@replayable` and `@replayable()` mark a deterministic method. For an audited write use `@replayable({ writes: true })`. The option must be a literal boolean on a method. Use the same session throughout the workflow. Review the entire implementation, including callbacks, because the decorator is your assertion that executing the JavaScript twice is safe.
- `@barrier` and `@barrier()` mark a method that executes once when reached outside replay. Use a separate top-level call, assignment to a new local, or return. Await asynchronous effects. Hoist queries and other helpers out of its arguments. The runtime rejects calls to the decorated method during capture or replay, including indirect calls.
- A method with its own contract keeps its original body inside a class decorated with `@fused`. A barrier method cannot itself be a fused workflow. Use one replay contract per declaration.
- The compiler follows named imports, including aliases, and namespace imports of the decorators from `singletrip`. It resolves method declarations through typed parameters, fields, constructor parameter properties, immutable aliases and concrete classes imported from project TypeScript modules. Use the standard Stage 3 decorator transform and run the plugin before erasing types or decorators. `singletrip/register` also transpiles TypeScript modules containing only these decorators.

### Auditing application code

An empty, undecorated subclass of global `Error` inherits its constructor. For a class with additional behavior, use `@replayable` on the class after auditing its constructor, field initializers and base class. You can also use the `/* @singletrip-replayable */` declaration comment. On a direct subclass of `CoalescingRepository` or `DrizzleTableRepository` the class contract covers inherited `findById` and `findByIds`, including on an injected repository. Audit the loader as well. Overrides and custom methods are checked individually. For a subclass of `CoalescingRepository<Row, Id, AppSession>`, the third type argument identifies the inherited `this.session` in a visible query method. Omitting that argument or shadowing the field with a getter loses that evidence. Keep logging, notifications and updates to shared state outside audited code.

Prefer `@replayable({ writes: true })` for mutation methods. Use `await /* @singletrip-replayable write */ applyChanges(input)` for a deterministic helper without a visible method declaration. Typed `session.mutate(plan)` is a write automatically. Inline steps can use `session.step.raw(...)` on `PgSingleTripSession` or the Drizzle session’s `insert`, `update` and `delete` step builders. Arguments and callbacks still undergo replay checks. The compiler treats comment-marked helpers named `insert`, `create`, `save`, `update`, `delete`, `remove`, `mutate`, `upsert` or `write` and names such as `createDeal` as possible writes. The name alone never authorizes replay.

Before dispatch the runtime checks the actual captured steps, including nested helpers. A write in a read-only stage, a write with a replay-only guard, a read following a write or a different coordinator fails with `UnfusableBarrierError`. Static checks cannot inspect arbitrary helper bodies or undo external effects.

### Local state

Assignments, increments, decrements, destructuring and loop targets must write to mutable locals created in the same function and stage. Property and element writes and `delete` fail even through aliases. A call marker cannot authorize a mutation in an argument. Put an intentional effect in a top-level barrier statement or move it after the workflow.

```ts
import type { PgSingleTripSession } from "singletrip/pg";

async function countRows(request: PgSingleTripSession) {
  "use singletrip";
  const result = await request.db.query("SELECT id FROM projects");
  let count = 0;
  for (const row of result.rows) {
    if (row.id) count++;
  }
  /* @singletrip-barrier */ metrics.record(count);
  return count;
}
```

### Other recognized calls

- Standard conversions, selected `Math` methods, common error constructors and memoized identity and time calls are recognized. Shadowing a built-in with a parameter or a local variable removes that exemption.
- Import SQL helpers directly by name. Within database calls the transform recognizes common predicates such as `eq` from `drizzle-orm`, the `sql` tag from `drizzle-orm` or `kysely`, and `pgSql` from `singletrip/pg`.
- Drizzle named imports support aliases and predicates such as `ilike`, `between`, `exists`, `arrayContains` and `arrayOverlaps`, plus aggregates such as `countDistinct`. In relational reads use `where: (t, { and, eq }) => and(eq(t.id, id), eq(t.active, true))`. In Kysely use `.where(eb => eb.or([eb(eb.ref("id"), "=", id), eb("active", "=", true)]))`. The transform checks parameter bindings and nested calls. A shadowing variable named `eq` or `eb` receives no special treatment.
- Static SQL may start with a comment or a read-only `WITH` clause. Modifying CTEs count as writes and must run as [standalone statements](./mutations-and-guarded-ctes.md).
- Inline `map` and `filter` projections are recognized on array literals and `const` bindings initialized with an array literal or an awaited database query. The compiler checks the callback body too. Other receivers and named callbacks require an explicit replay decision.

### Stable IDs and timestamps

SingleTrip memoizes calls to `generateUuidV7()` imported from `singletrip`, `randomUUID()` from `node:crypto` or `crypto`, global `crypto.randomUUID()`, `Date.now()` and `new Date()`. Keep them out of callbacks and guards. Each invocation of a transformed method has its own memoized values, recorded in call order. Keep that order stable across capture and replay.

See `tests/unit/replay-safety.test.ts` for rejected examples and `tests/integration/pg-result-equivalence.test.ts` for observed invocation counts and dispatches.

## How the SQL works

During capture the runtime records SQL and parameters without a database call. The placeholder for a result lets the compiler identify which earlier step supplies a later argument. `createCteSymbolicResult`, `createCteRowRef` and `createCteColumnToken` produce the corresponding proxies and references. `isCteColumnToken` and `extractCteStepId` identify those references.

For a scalar dependency such as `member.orgId`, `compilePgFusePlan` substitutes a subquery selecting the required field from the earlier result. It resolves column names using the field mapping, `SessionOptions.columnNameResolver` (for example `camelToSnakeCase`) or the SQL projection. Select a unique row or make the first row deterministic.

For a supported early exit before a write, `fuseGuard` describes the condition for proceeding. The connector combines the checks in order and `injectPgWriteGuardPredicate` applies the combined predicate to each write. A pending context guard runs first. On replay, the original JavaScript checks see real rows and can return or throw the corresponding application error. Statement triggers may still run even when a guard prevents row changes.

### A dependent debit

This simplified SQL illustrates [the Drizzle debit](#drizzle-with-a-repository). The actual statement also returns guard outcomes and [typed result data](./architecture.md) for replay. The update checks both the earlier decision and the target row at the time of the change.

```sql
WITH member AS (
  SELECT id, org_id, role FROM members WHERE id = $1
), org AS (
  SELECT id, active, credits FROM organizations
  WHERE id = (SELECT org_id FROM member)
), allowed AS (
  SELECT EXISTS (SELECT 1 FROM member WHERE role = 'admin')
     AND EXISTS (SELECT 1 FROM org WHERE active AND credits >= $2) AS ok
)
UPDATE organizations
SET credits = credits - $2
WHERE id = (SELECT id FROM org)
  AND (SELECT ok FROM allowed)
  AND active AND credits >= $2
RETURNING id, credits;
```

### A set of related rows

A direct projection like `dealRows.map(d => d.ownerId)` passed to `inArray(members.id, ownerIds)` can become a subquery. PostgreSQL uses the first set of rows without waiting for JavaScript to assemble the IDs.

```sql
WITH
  "_st_r0" AS (
    SELECT "id", "owner_id", "title" FROM "deals" WHERE "deals"."org_id" = $1
  ),
  "_st_r1" AS (
    SELECT "id", "email", "role"
    FROM "members"
    WHERE "members"."id" IN (SELECT "_st_r0"."owner_id" FROM "_st_r0")
  )
SELECT * FROM "_st_r1";
```
