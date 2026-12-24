import {
  executeCompiledFusePlan,
  fuseGuard,
  SingleTripCoordinator,
  UnfusableBarrierError,
  UnsupportedCapabilityError,
} from "singletrip";
import { SingleTripPgClient } from "singletrip/pg";
import { describe, expect, it, vi } from "vitest";

function request() {
  const dispatch = vi.fn(() => {
    throw new Error("Unusable plans must stop before dispatch");
  });
  const coordinator = new SingleTripCoordinator({
    dialectName: "custom",
    capabilities: {
      supportsReadFusion: true,
      supportsAtomicMutationPlan: true,
      supportsReturning: true,
      supportsUnifiedFusePlan: true,
    },
    executeReadBatch: dispatch,
    executeMutationPlan: dispatch,
    executeUnifiedPlan: dispatch,
  });
  return { coordinator, db: new SingleTripPgClient(coordinator), dispatch };
}

describe("Conditional plans on custom connectors", () => {
  it.each(["scalar", "branch"])("requires explicit support for %s", async (kind) => {
    const { coordinator, db, dispatch } = request();
    const run = executeCompiledFusePlan(null, [coordinator], {
      targetName: "customPlan",
      hasWrites: false,
      execute: (_this, _args, helper) =>
        kind === "scalar"
          ? db.query("SELECT $1::integer", [helper.choose(fuseGuard.isTrue(true), 1, 0)])
          : helper.branch(
              () => fuseGuard.isTrue(true),
              () => true,
              () => db.query("SELECT 1"),
              () => db.query("SELECT 2"),
            ),
    });
    await expect(run).rejects.toThrow(UnsupportedCapabilityError);
    expect(dispatch).not.toHaveBeenCalled();
    expect(coordinator.metrics().roundTripsUsed).toBe(0);
  });

  it.each(["follow-up", "extra arm query", "missing arm query"])(
    "rejects a malformed conditional read with %s",
    async (mode) => {
      const { coordinator, db, dispatch } = request();
      const run = executeCompiledFusePlan(null, [coordinator], {
        targetName: "malformedPlan",
        hasWrites: false,
        execute: async (_this, _args, helper) => {
          await helper.branch(
            () => fuseGuard.isTrue(true),
            () => true,
            () => db.query("SELECT 1"),
            async () => {
              if (mode === "extra arm query") {
                await db.query("SELECT 2");
              }
              return mode === "missing arm query" ? null : db.query("SELECT 3");
            },
          );
          return db.query("SELECT 4");
        },
      });
      await expect(run).rejects.toThrow(UnfusableBarrierError);
      expect(dispatch).not.toHaveBeenCalled();
      expect(coordinator.metrics().roundTripsUsed).toBe(0);
    },
  );
});
