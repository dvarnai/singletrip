# Generate IDs before writing related rows

A new project needs a first task. If the application inserts the project, awaits its ID, then inserts the task, it needs two database trips. With the default one-trip budget the second call fails, even though the project may already be committed.

Use client-generated UUIDv7 primary keys for application entities. Generate the project ID once, put it on both rows and send both writes in [one mutation plan](./mutations-and-guarded-ctes.md#plan-the-writes-together). Generating IDs and building steps cost **zero trips**. Executing the plan costs **one**.

## Choose where to generate the ID

- If another row needs the key, allocate it explicitly with `generateUuidV7()` from `singletrip`. Pass the same value to each repository that builds a step. This works with raw SQL, Kysely and Drizzle.
- If only the row itself needs the key, Drizzle can supply it. Declare the UUID primary key with `primaryUuidV7()` from `singletrip/drizzle` and omit `id` when inserting. Use `.returning({ id: projects.id })` to send the generated ID back to the caller in the write response.

```ts
import { pgTable, text } from "drizzle-orm/pg-core";
import { primaryUuidV7 } from "singletrip/drizzle";

export const projects = pgTable("projects", {
  id: primaryUuidV7(), // defaults to column name "id"
  name: text("name").notNull(),
});
```

`primaryUuidV7()` registers a Drizzle `$defaultFn` that runs in the application. Use `primaryUuidV7("pk")` for a column named `pk`. Other clients inserting into the same table must supply their own UUIDs unless they have a separate default.

## Insert a parent and child in one trip

This example uses the `projects` table above and a `project_tasks` table with a UUID foreign key. Define both tables in your schema.

```ts
import { uuid } from "drizzle-orm/pg-core";

export const projectTasks = pgTable("project_tasks", {
  id: primaryUuidV7(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id),
  title: text("title").notNull(),
});
```

In the application service, take the existing Drizzle request session and the validated project name. Register any [context guards](./auth-and-middleware.md) before calling the service.

```ts
import { generateUuidV7 } from "singletrip";

const projectId = generateUuidV7();
const project = session.step.insert(projects).values({ id: projectId, name });
const firstTask = session.step
  .insert(projectTasks)
  .values({ projectId, title: "Plan kickoff" })
  .returning({ id: projectTasks.id });

const created = session.unwrap(await session.mutate({ steps: { project, firstTask } }));
const taskId = created.firstTask[0]?.id;
```

Both steps know `projectId` before dispatch. Drizzle supplies the task's own ID. The foreign key enforces the relationship. Neither step needs to read a table changed by the other. A foreign key or uniqueness error rolls back both inserts. A failed guard blocks both inserts and `unwrap` throws `GuardRejectedError`.

Keep the plain inserts here if both rows are required. If an insert uses `ON CONFLICT DO NOTHING`, PostgreSQL can skip that row without failing the statement. A sibling step still runs. When later work requires proof that an earlier insert changed a row, [use its `RETURNING` result in SQL](./mutations-and-guarded-ctes.md#when-one-write-depends-on-another).

For many rows with the same columns, build one [bulk insert](./mutations-and-guarded-ctes.md#bulk-inserts-and-stored-procedures) with a generated ID per row. See [organizing a request](./eliminating-waterfalls.md) for other ways to remove sequential calls.

## Ordering and scope

`generateUuidV7()` uses a 48-bit millisecond timestamp, a 12-bit sequence and 62 random bits. The generator increments the sequence when the clock repeats or moves backward. If it runs out of sequence values, it advances its logical clock. This keeps IDs increasing within one generator instance and tends to group recent keys together in a B-tree.

Processes and Worker isolates have independent clocks and sequences. Use a separate timestamp or ordering field when the application needs a particular event order. An ID alone gives no evidence that a row exists, that its transaction committed or that the caller may access it.

The [optional compiler](./cross-await-fusion.md) reuses the result of recognized `generateUuidV7()` calls during replay. Separate nested invocations have their own allocations.
