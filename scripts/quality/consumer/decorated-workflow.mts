import assert from "node:assert/strict";
import { fused, SingleTripCoordinator, SingleTripSession } from "singletrip";
import { SingleTripPgClient } from "singletrip/pg";
import { Catalog, notifications } from "./decorated-repository.mts";

class Checkout {
  @fused
  public async reserve(session: SingleTripSession<SingleTripPgClient>) {
    const catalog = new Catalog(session, "catalog");
    const item = await catalog.findById(7);
    if (!item) {
      throw new Error("Missing item");
    }
    const before = await catalog.available(item.id);
    const after = await catalog.reserve(item.id);
    await catalog.notify(after);
    return { before, after };
  }
}

let calls = 0;
const coordinator = new SingleTripCoordinator({
  dialectName: "consumer",
  capabilities: {
    supportsReadFusion: true,
    supportsAtomicMutationPlan: true,
    supportsReturning: true,
    supportsUnifiedFusePlan: true,
  },
  executeReadBatch: () => assert.fail("Expected a compiled read"),
  executeMutationPlan: () => assert.fail("Expected a compiled write"),
  executeUnifiedPlan: async ({ steps, guards }) => {
    calls++;
    assert.deepEqual(notifications, []);
    assert.deepEqual(
      steps.map((step) => step.kind),
      ["read", "read", "write"],
    );
    assert.equal(guards.length, 1);
    const rows = [{ id: 7 }, { stock: 5 }, { stock: 4 }];
    const stepRows = Object.fromEntries(steps.map((step, i) => [step.id, [rows[i]]]));
    return { ok: true, failedGuards: [], stepRows };
  },
});
const session = new SingleTripSession({
  coordinator,
  db: new SingleTripPgClient(coordinator),
  step: {},
});
const result = await new Checkout().reserve(session);
assert.deepEqual(result, { before: 5, after: 4 });
assert.deepEqual(notifications, [4]);
assert.equal(calls, 1);
assert.equal(session.metrics().roundTripsUsed, 1);
