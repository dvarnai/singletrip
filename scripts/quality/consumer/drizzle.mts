import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import type { ManagedSession, MutationStepDescriptor } from "singletrip";
import {
  createDrizzlePgSession,
  DrizzleSchemaMetadataProvider,
  DrizzleTableRepository,
  openDrizzlePgPoolSession,
  PgDeleteStepBuilder,
  PgInsertStepBuilder,
  PgMutationStepFactory,
  PgUpdateStepBuilder,
  withDrizzle,
  withDrizzlePgPoolSession,
} from "singletrip/drizzle";
import type { DrizzlePgSession } from "singletrip/drizzle";
import { createPgSession } from "singletrip/pg";
import { projects } from "./projects.mjs";
import { openAppSession } from "./worker.mjs";

const schema = { projects };
const metadata = new DrizzleSchemaMetadataProvider(schema).extractSchemaMetadata();
assert.deepEqual(metadata.projects?.primaryKey, ["id"]);
assert.equal(projects.id.primary, true);
const client = { query: () => assert.fail("Building a plan should not issue a query") };
const session: DrizzlePgSession<typeof schema> = createDrizzlePgSession({
  client,
  schema,
});
const wrapped = withDrizzle(createPgSession({ client }), { schema });
const repo = new DrizzleTableRepository({
  name: "projects",
  session: wrapped,
  table: projects,
  idColumn: projects.id,
  extractId: (project) => project.id,
});
const empty: readonly { id: string; name: string }[] = await repo.findByIds([]);
assert.deepEqual(empty, []);

const step: PgMutationStepFactory = session.step;
const where = eq(projects.name, "example");
const add: MutationStepDescriptor<readonly { id: string; name: string }[]> = step
  .insert(projects)
  .values({ name: "example" })
  .onConflictDoNothing()
  .returning();
const edit: MutationStepDescriptor<readonly { title: string }[]> = step
  .update(projects)
  .set({ name: "renamed" })
  .where(where)
  .returning({ title: projects.name });
const remove: MutationStepDescriptor<readonly { id: string }[]> = step
  .delete(projects)
  .where(where)
  .returning({ id: projects.id });
assert.ok(add instanceof PgInsertStepBuilder);
assert.ok(edit instanceof PgUpdateStepBuilder);
assert.ok(remove instanceof PgDeleteStepBuilder);
assert.equal(session.metrics().roundTripsUsed, 0);

const connectionString = "postgresql://localhost/unused";
const managed: ManagedSession<DrizzlePgSession<typeof schema>>[] = [
  openAppSession({ DATABASE: { connectionString } }),
  openDrizzlePgPoolSession({ connectionString, schema }),
];
for (const opened of managed) {
  assert.ok(opened.session.db.query.projects);
  assert.ok(opened.close);
  await opened.close();
}
const trips: number = await withDrizzlePgPoolSession({
  connectionString,
  schema,
  action: async (app) => app.metrics().roundTripsUsed,
});
assert.equal(trips, 0);
