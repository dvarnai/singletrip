import assert from "node:assert/strict";
import { fused, SingleTripCoordinator, SingleTripSession } from "singletrip";
import { transformSingleTripFused } from "singletrip/compiler";
import { pgSql } from "singletrip/pg";
import { registerSingleTripHooks } from "singletrip/register";

assert.equal(transformSingleTripFused("export const n = 1;").transformed, false);
registerSingleTripHooks();

let calls = 0;
const coordinator = new SingleTripCoordinator({
  dialectName: "consumer",
  capabilities: {
    supportsReadFusion: true,
    supportsAtomicMutationPlan: false,
    supportsReturning: false,
    supportsUnifiedFusePlan: true,
  },
  executeReadBatch: () => assert.fail("Expected a compiled plan"),
  executeMutationPlan: () => assert.fail("Unexpected mutation"),
  executeUnifiedPlan: async ({ steps }) => {
    calls += 1;
    assert.equal(steps.length, 2);
    const stepRows = Object.fromEntries(
      steps.map((step, index) => [step.id, [{ value: index + 1 }]]),
    );
    return { ok: true, failedGuards: [], stepRows };
  },
});
const session = new SingleTripSession({
  coordinator,
  step: {},
  db: {
    lookup: (value: number) =>
      coordinator.enqueueRead({
        label: "lookup",
        payload: pgSql`SELECT ${value} AS value`,
        decodeRows: (rows) => rows[0] as { value: number },
      }),
  },
});

class Consumer {
  @fused
  public async load(active: typeof session): Promise<number> {
    const first = await /* @singletrip-replayable */ active.db.lookup(1);
    const second = await /* @singletrip-replayable */ active.db.lookup(first.value);
    return second.value;
  }
}

assert.equal(await new Consumer().load(session), 2);
assert.equal(calls, 1);
assert.equal(session.metrics().roundTripsUsed, 1);
