import assert from "node:assert/strict";
import { fused, SingleTripCoordinator, SingleTripSession } from "singletrip";
import { openHyperdriveSession } from "singletrip/cloudflare";
import { transformSingleTripFused } from "singletrip/compiler";
import { createExpressSingleTrip } from "singletrip/express";
import { createHonoSingleTrip } from "singletrip/hono";
import { createIttySingleTrip } from "singletrip/itty";
import { pgSql } from "singletrip/pg";
import { registerSingleTripHooks } from "singletrip/register";

for (const api of [
  openHyperdriveSession,
  transformSingleTripFused,
  createExpressSingleTrip,
  createHonoSingleTrip,
  createIttySingleTrip,
  registerSingleTripHooks,
]) {
  assert.equal(typeof api, "function");
}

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
    const first = await active.db.lookup(1);
    const second = await active.db.lookup(first.value);
    return second.value;
  }
}

assert.equal(await new Consumer().load(session), 2);
assert.equal(calls, 1);
assert.equal(session.metrics().roundTripsUsed, 1);
