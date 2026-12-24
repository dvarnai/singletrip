import { describe, expect, it } from "vitest";
import {
  SingleTripCoordinator,
  SingleTripSession,
  UntransformedFuseError,
  fused,
} from "../../src/index.ts";
import type {
  ConnectorCapabilities,
  ConnectorMutationResponse,
  DatabaseConnector,
  MutationPlanSpec,
  ReadBatchItem,
} from "../../src/index.ts";

class StubConnector implements DatabaseConnector {
  public readonly dialectName = "stub";
  public readonly capabilities: ConnectorCapabilities = {
    supportsReadFusion: true,
    supportsAtomicMutationPlan: true,
    supportsReturning: true,
  };

  public executeReadBatch(
    items: readonly ReadBatchItem<readonly unknown[]>[],
  ): Promise<readonly (readonly unknown[])[]> {
    return Promise.resolve(items.map((item) => item.decodeRows([[item.label]])));
  }

  public executeMutationPlan(
    _plan: MutationPlanSpec,
  ): Promise<ConnectorMutationResponse> {
    return Promise.resolve({ ok: true, failedGuards: [], stepRows: {} });
  }
}

function createStubSession() {
  const coordinator = new SingleTripCoordinator(new StubConnector(), {
    maxRoundTrips: 1,
  });
  return new SingleTripSession({
    db: {
      read: (label: string) =>
        coordinator.enqueueRead({
          label,
          payload: { sql: "SELECT 1", params: [] },
          decodeRows: (rows) => {
            const first = rows[0];
            return Array.isArray(first) ? (first as readonly unknown[])[0] : undefined;
          },
        }),
    },
    step: {},
    coordinator,
  });
}

type StubSession = ReturnType<typeof createStubSession>;

class StrictUntransformedService {
  @fused
  public async loadTwice(session: StubSession): Promise<readonly unknown[]> {
    const a = await session.db.read("a");
    const b = await session.db.read("b");
    return [a, b];
  }
}

class StagedFallbackService {
  @fused({ untransformed: "staged", maxStages: 2 })
  public async loadTwice(session: StubSession): Promise<readonly unknown[]> {
    const a = await session.db.read("a");
    const b = await session.db.read("b");
    return [a, b];
  }
}

describe("Untransformed @fused runtime behavior", () => {
  it("throws UntransformedFuseError by default when compiler plugin did not transform the method", async () => {
    const session = createStubSession();
    const service = new StrictUntransformedService();
    await expect(service.loadTwice(session)).rejects.toBeInstanceOf(
      UntransformedFuseError,
    );
  });

  it("supports opt-in untransformed: 'staged' fallback with tracked budget allowance", async () => {
    const session = createStubSession();
    const service = new StagedFallbackService();
    const out = await service.loadTwice(session);
    expect(out).toEqual(["a", "b"]);
    expect(session.metrics().roundTripsUsed).toBe(2);
    expect(session.metrics().history[0]?.allowanceReason).toBe(
      "untransformed-staged-fallback:loadTwice",
    );
  });
});
