import { describe, expect, it } from "vitest";
import {
  RoundTripBudgetExceededError,
  SingleTripCoordinator,
  SingleTripSession,
  UnsupportedCapabilityError,
} from "../../src/index.ts";
import type {
  ConnectorCapabilities,
  ConnectorMutationResponse,
  DatabaseConnector,
  MutationPlanSpec,
  ReadBatchItem,
} from "../../src/index.ts";

class FakeDialectConnector implements DatabaseConnector {
  public readonly dialectName = "fake-dialect";
  public readonly capabilities: ConnectorCapabilities;
  public readBatches: (readonly ReadBatchItem[])[] = [];
  public mutationPlans: MutationPlanSpec[] = [];

  public constructor(capabilities?: Partial<ConnectorCapabilities>) {
    this.capabilities = {
      supportsReadFusion: capabilities?.supportsReadFusion ?? true,
      supportsAtomicMutationPlan: capabilities?.supportsAtomicMutationPlan ?? true,
      supportsReturning: capabilities?.supportsReturning ?? true,
    };
  }

  public executeReadBatch(
    items: readonly ReadBatchItem<readonly unknown[]>[],
  ): Promise<readonly (readonly unknown[])[]> {
    this.readBatches.push(items);
    return Promise.resolve(
      items.map((item) => item.decodeRows([[`result:${item.label}`]])),
    );
  }

  public executeMutationPlan(plan: MutationPlanSpec): Promise<ConnectorMutationResponse> {
    this.mutationPlans.push(plan);
    const stepRows: Record<string, readonly (readonly unknown[])[]> = {};
    for (const step of plan.steps) {
      stepRows[step.name] = [[`mutated:${step.name}`]];
    }
    return Promise.resolve({
      ok: true,
      failedGuards: [],
      stepRows,
    });
  }
}

describe("Dialect-agnostic SingleTripCoordinator & SingleTripSession", () => {
  it("fuses concurrent reads and coalesced lookups into 1 round trip on a non-Postgres connector", async () => {
    const connector = new FakeDialectConnector();
    const coordinator = new SingleTripCoordinator(connector, { maxRoundTrips: 1 });
    const session = new SingleTripSession({
      db: {
        queryByLabel: (label: string) =>
          coordinator.enqueueRead({
            label,
            payload: { sql: `SELECT '${label}'`, params: [] },
            decodeRows: (rows) => {
              const firstRow = rows[0];
              const cell = Array.isArray(firstRow)
                ? (firstRow as readonly unknown[])[0]
                : undefined;
              return typeof cell === "string" ? cell : "";
            },
          }),
      },
      step: {},
      coordinator,
    });

    const batchLoader = async (keys: readonly string[]) => {
      const value = await session.db.queryByLabel(`batch:${keys.join(",")}`);
      return new Map(keys.map((key) => [key, `${key}->${value}`]));
    };

    const [directA, coalesced1, coalesced2, coalescedDuplicate] = await Promise.all([
      session.db.queryByLabel("directA"),
      session.coalesce("items", "k1", batchLoader),
      session.coalesce("items", "k2", batchLoader),
      session.coalesce("items", "k1", batchLoader),
    ]);

    expect(directA).toBe("result:directA");
    expect(coalesced1).toBe("k1->result:batch:k1,k2");
    expect(coalesced2).toBe("k2->result:batch:k1,k2");
    expect(coalescedDuplicate).toBe("k1->result:batch:k1,k2");

    expect(connector.readBatches).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(session.metrics().statementsExecuted).toBe(2);
    expect(session.metrics().coalescedLookups).toBe(2);
  });

  it("enforces maxRoundTrips and allows explicit budget expansion with reason tracking", async () => {
    const connector = new FakeDialectConnector();
    const coordinator = new SingleTripCoordinator(connector, { maxRoundTrips: 1 });
    const session = new SingleTripSession({
      db: {
        read: (label: string) =>
          coordinator.enqueueRead({
            label,
            payload: { sql: "SELECT 1", params: [] },
            decodeRows: (rows) => {
              const firstRow = rows[0];
              return Array.isArray(firstRow)
                ? (firstRow as readonly unknown[])[0]
                : undefined;
            },
          }),
      },
      step: {},
      coordinator,
    });

    await session.db.read("first-read");

    await expect(session.db.read("waterfall-read")).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    expect(connector.readBatches).toHaveLength(1);

    const allowed = await session.withAdditionalBudget(
      1,
      "post-webhook-verification",
      () => session.db.read("authorized-second-read"),
    );

    expect(allowed).toBe("result:authorized-second-read");
    expect(connector.readBatches).toHaveLength(2);
    expect(session.metrics().history[1]?.allowanceReason).toBe(
      "post-webhook-verification",
    );
  });

  it("throws UnsupportedCapabilityError if a connector lacks fusion or atomic mutation support", async () => {
    const limitedConnector = new FakeDialectConnector({
      supportsReadFusion: false,
      supportsAtomicMutationPlan: false,
    });
    const coordinator = new SingleTripCoordinator(limitedConnector, {
      maxRoundTrips: 2,
    });

    await expect(
      Promise.all([
        coordinator.enqueueRead({
          label: "q1",
          payload: { sql: "SELECT 1", params: [] },
          decodeRows: () => 1,
        }),
        coordinator.enqueueRead({
          label: "q2",
          payload: { sql: "SELECT 2", params: [] },
          decodeRows: () => 2,
        }),
      ]),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    await expect(
      coordinator.mutate({
        steps: {
          s1: {
            toMutationStepSpec: (name) => ({
              name,
              kind: "insert",
              unguardedQuery: { sql: "INSERT INTO t VALUES (1)", params: [] },
              buildGuardedQuery: () => ({ sql: "INSERT INTO t VALUES (1)", params: [] }),
              columnCastModes: [],
              hasReturning: false,
              decodeRows: () => [],
            }),
          },
        },
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
  });

  it("fails closed when verifyContextGuards is called without any registered or explicit guards", async () => {
    const connector = new FakeDialectConnector();
    const coordinator = new SingleTripCoordinator(connector);
    const session = new SingleTripSession({
      db: {},
      step: {},
      coordinator,
    });

    await expect(session.verifyContextGuards()).rejects.toThrow(
      /requires at least one registered context guard/iu,
    );
    expect(connector.readBatches).toHaveLength(0);
  });
});
