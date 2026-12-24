import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SingleTripCoordinator, UnfusableBarrierError } from "singletrip";
import type { UnifiedFusePlanSpec } from "singletrip";
import { analyzeSingleTripFusion, transformSingleTripFused } from "singletrip/compiler";
import {
  pgAncestors,
  pgBulkInsert,
  pgProcedure,
  pgRelatedRows,
  SingleTripPgClient,
} from "singletrip/pg";
import type {
  PgAncestorsOptions,
  PgBulkInsertOptions,
  PgProcedureOptions,
  PgRelatedRowsOptions,
  PgRowSource,
} from "singletrip/pg";

const nodes = { table: "nodes", key: "id", columns: ["id"] } satisfies PgRowSource;
const related = {
  parent: nodes,
  child: { ...nodes, parentKey: "owner" },
  parentKeys: [7],
  limitPerParent: 2,
} satisfies PgRelatedRowsOptions;
const ancestors = {
  ...nodes,
  parentKey: "owner",
  start: 7,
  maxDepth: 3,
  maxRows: 4,
} satisfies PgAncestorsOptions;
const insert = {
  table: "nodes",
  columns: ["id"],
  rows: [[7], [9]],
} satisfies PgBulkInsertOptions;
const procedure = {
  schema: "app",
  name: "refresh",
  values: [7],
} satisfies PgProcedureOptions;

assert.deepEqual(pgBulkInsert(insert), {
  text: 'INSERT INTO "nodes" ("id") VALUES ($1), ($2)',
  values: [7, 9],
});
assert.deepEqual(pgProcedure(procedure), {
  text: 'CALL "app"."refresh"($1)',
  values: [7],
});

async function family(client: SingleTripPgClient, direction: string) {
  "use singletrip";
  switch (direction) {
    case "down":
      return client.query(pgRelatedRows(related));
    case "up":
      return client.query(pgAncestors(ancestors));
    default:
      return null;
  }
}

async function batch(client: SingleTripPgClient, ids: readonly number[]) {
  "use singletrip";
  return Promise.all(
    ids.map((id) =>
      client.query<{ id: number }>("SELECT id FROM nodes WHERE id = $1", [id]),
    ),
  );
}

// Inspect the same source the installed Node hook compiles, then exercise the
// generated plans against a connector that rejects untransformed reads.
const source = readFileSync(new URL(import.meta.url), "utf8");
const options = { fileName: import.meta.url };
const report = analyzeSingleTripFusion(source, options);
assert.deepEqual(transformSingleTripFused(source, options).report, report);
for (const name of ["family", "batch"]) {
  const entry = report.find((plan) => plan.targetName === name);
  assert.equal(entry?.status, "fused");
  assert.equal(entry.estimatedRoundTrips, 1);
}

function request() {
  const plans: UnifiedFusePlanSpec[] = [];
  const coordinator = new SingleTripCoordinator({
    dialectName: "consumer",
    capabilities: {
      supportsReadFusion: true,
      supportsAtomicMutationPlan: false,
      supportsReturning: false,
      supportsUnifiedFusePlan: true,
    },
    executeReadBatch: () => assert.fail("Expected a compiled read"),
    executeMutationPlan: () => assert.fail("Unexpected mutation"),
    executeUnifiedPlan: async (plan) => {
      plans.push(plan);
      const stepRows = Object.fromEntries(
        plan.steps.map((step) => {
          assert.equal(step.kind, "read");
          return [step.id, [{ id: step.payload.params[0] }]];
        }),
      );
      return { ok: true, failedGuards: [], stepRows };
    },
  });
  return { client: new SingleTripPgClient(coordinator), plans };
}

for (const [direction, expected] of [
  ["down", /LEFT JOIN LATERAL/u],
  ["up", /WITH RECURSIVE/u],
] as const) {
  const { client, plans } = request();
  assert.equal(await family(client, "none"), null);
  assert.equal(plans.length, 0);
  await family(client, direction);
  assert.equal(plans.length, 1);
  assert.equal(plans[0]?.steps.length, 1);
  assert.match(plans[0]?.steps[0]?.payload.sql ?? "", expected);
}

const { client, plans } = request();
assert.deepEqual(await batch(client, []), []);
await assert.rejects(
  batch(
    client,
    Array.from({ length: 101 }, (_, index) => index),
  ),
  UnfusableBarrierError,
);
assert.equal(plans.length, 0);
const results = await batch(client, [9, 7, 9]);
assert.deepEqual(
  results.map((result) => result.rows[0]?.id),
  [9, 7, 9],
);
assert.equal(plans.length, 1);
