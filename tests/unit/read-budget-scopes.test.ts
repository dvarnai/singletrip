import { describe, expect, it, vi } from "vitest";
import { SingleTripPgClient } from "../../src/connectors/pg/index.ts";
import { RoundTripBudgetExceededError, SingleTripCoordinator } from "../../src/index.ts";

function request(maxRoundTrips = 0) {
  const dispatches: string[][] = [];
  const coordinator = new SingleTripCoordinator(
    {
      dialectName: "test",
      capabilities: {
        supportsReadFusion: true,
        supportsAtomicMutationPlan: false,
        supportsReturning: false,
      },
      fingerprintReadSql: (sql) => sql,
      executeReadBatch(items) {
        dispatches.push(items.map((item) => item.payload.sql));
        return Promise.resolve(
          items.map((item) => item.decodeRows([{ sql: item.payload.sql }])),
        );
      },
      executeMutationPlan() {
        throw new Error("Unexpected mutation");
      },
    },
    { maxRoundTrips },
  );
  const db = new SingleTripPgClient(coordinator);
  const reasons = () => coordinator.metrics().history.map((trip) => trip.allowanceReason);
  return { coordinator, db, dispatches, reasons };
}

async function checkOnlyScopedSucceeds(
  scopedFirst: boolean,
  scoped: () => Promise<unknown>,
  unrelated: () => Promise<unknown>,
) {
  const outcomes = await Promise.allSettled(
    scopedFirst ? [scoped(), unrelated()] : [unrelated(), scoped()],
  );
  expect(outcomes[scopedFirst ? 0 : 1].status).toBe("fulfilled");
  const denied = outcomes[scopedFirst ? 1 : 0];
  if (
    denied.status !== "rejected" ||
    !(denied.reason instanceof RoundTripBudgetExceededError)
  ) {
    throw new Error("Expected the unrelated read to exceed its budget");
  }
  return denied.reason;
}

describe("Read allowances belong to callers in the batch window", () => {
  it.each([true, false])(
    "separates identical SQL before deduplication (scoped first = %s)",
    async (scopedFirst) => {
      const { coordinator, db, dispatches, reasons } = request(1);
      await db.query("SELECT 0");
      const read = () => db.query("SELECT 1");
      const error = await checkOnlyScopedSucceeds(
        scopedFirst,
        () => coordinator.withAdditionalBudget(1, "approved", read),
        read,
      );
      expect(error).toMatchObject({ roundTripsUsed: 1, maxRoundTrips: 1 });
      expect(dispatches).toEqual([["SELECT 0"], ["SELECT 1"]]);
      expect(reasons()).toEqual([undefined, "approved"]);
      expect(coordinator.metrics()).toMatchObject({
        logicalStatements: 2,
        deduplicatedStatements: 0,
        maxRoundTrips: 2,
      });
    },
  );

  it.each([true, false])(
    "restores the loader context even for duplicate keys (scoped first = %s)",
    async (scopedFirst) => {
      const { coordinator, db, dispatches, reasons } = request();
      const load = vi.fn(async (keys: readonly number[]) => {
        await Promise.resolve();
        await db.query("SELECT 1");
        return new Map(keys.map((key) => [key, "ok"]));
      });
      const lookup = () => coordinator.coalesce("items", 1, load);
      await checkOnlyScopedSucceeds(
        scopedFirst,
        () =>
          coordinator.withAdditionalBudget(1, "items", () =>
            Promise.all([lookup(), lookup()]),
          ),
        lookup,
      );
      expect(load).toHaveBeenCalledTimes(2);
      expect(dispatches).toEqual([["SELECT 1"]]);
      expect(reasons()).toEqual(["items"]);
      expect(coordinator.metrics().coalescedLookups).toBe(1);
    },
  );

  it("uses the query's scope when a lease and a loader extend the quiet window", async () => {
    const { coordinator, db, dispatches, reasons } = request();
    const idle = coordinator.coalesce("cached", 1, () =>
      Promise.resolve(new Map([[1, 2]])),
    );
    const client = await db.asPgPool().connect();
    try {
      const result = await coordinator.withAdditionalBudget(1, "leased", async () => {
        await Promise.resolve();
        return client.query("SELECT 1");
      });
      expect(result.rows).toEqual([{ sql: "SELECT 1" }]);
      expect(await idle).toBe(2);
      expect(dispatches).toEqual([["SELECT 1"]]);
      expect(reasons()).toEqual(["leased"]);
    } finally {
      client.release();
    }
  });

  it("does not grant credit to a leased reader from the pending scheduler", async () => {
    const { coordinator, db, dispatches, reasons } = request();
    const active = coordinator.withAdditionalBudget(1, "direct", () =>
      db.query("SELECT 1"),
    );
    for (let tick = 0; tick < 8; tick++) {
      await Promise.resolve();
    }
    expect(dispatches).toHaveLength(0);
    const lease = await db.asPgPool().connect();
    try {
      await checkOnlyScopedSucceeds(
        true,
        () => active,
        () => lease.query("SELECT 2"),
      );
      expect(dispatches).toEqual([["SELECT 1"]]);
      expect(reasons()).toEqual(["direct"]);
    } finally {
      lease.release();
    }
  });

  it("uses one ordinary trip for mixed work when all readers have access", async () => {
    const { coordinator, db, dispatches, reasons } = request(1);
    await Promise.all([
      coordinator.withAdditionalBudget(1, "unused", () => db.query("SELECT 1")),
      db.query("SELECT 2"),
    ]);
    expect(dispatches).toEqual([["SELECT 1", "SELECT 2"]]);
    expect(reasons()).toEqual([undefined]);
    expect(coordinator.metrics().maxRoundTrips).toBe(1);
  });

  it("restores each caller's context when decoding shared results", async () => {
    const { coordinator, dispatches } = request(1);
    const inspect = () =>
      coordinator.enqueueRead({
        label: "inspect",
        payload: { sql: "SELECT 1", params: [] },
        decodeRows: () => coordinator.metrics().maxRoundTrips,
      });
    const limits = await Promise.all([
      coordinator.withAdditionalBudget(1, "one", inspect),
      coordinator.withAdditionalBudget(2, "two", inspect),
      inspect(),
    ]);
    expect(limits).toEqual([2, 3, 1]);
    expect(dispatches).toEqual([["SELECT 1"]]);
    expect(coordinator.metrics().maxRoundTrips).toBe(1);
  });

  it("shares a common parent grant and keeps the inner allowance available", async () => {
    const { coordinator, db, dispatches, reasons } = request();
    await coordinator.withAdditionalBudget(1, "outer", async () => {
      const nested = coordinator.withAdditionalBudget(1, "inner", async () => {
        await db.query("SELECT 1");
        await db.query("SELECT 3");
      });
      await Promise.all([nested, db.query("SELECT 2")]);
      await expect(db.query("SELECT 4")).rejects.toBeInstanceOf(
        RoundTripBudgetExceededError,
      );
    });
    expect(dispatches).toEqual([["SELECT 1", "SELECT 2"], ["SELECT 3"]]);
    expect(reasons()).toEqual(["outer", "inner"]);
  });

  it("charges unrelated callback grants separately, even with identical reasons", async () => {
    const { coordinator, db, dispatches, reasons } = request();
    const run = () =>
      coordinator.withAdditionalBudget(1, "same", async () => {
        await db.query("SELECT 1");
        await expect(db.query("SELECT 2")).rejects.toBeInstanceOf(
          RoundTripBudgetExceededError,
        );
      });
    await Promise.all([run(), run()]);
    expect(dispatches).toEqual([["SELECT 1"], ["SELECT 1"]]);
    expect(reasons()).toEqual(["same", "same"]);
  });

  it("rechecks expiry when detached work overlaps a live callback", async () => {
    const { coordinator, db, dispatches, reasons } = request();
    const { detached } = await coordinator.withAdditionalBudget(1, "expired", () =>
      Promise.resolve({ detached: db.query("SELECT 1") }),
    );
    await checkOnlyScopedSucceeds(
      false,
      () => coordinator.withAdditionalBudget(1, "live", () => db.query("SELECT 2")),
      () => detached,
    );
    expect(dispatches).toEqual([["SELECT 2"]]);
    expect(reasons()).toEqual(["live"]);
  });

  it("shares an eager follow-up across callers without spending a private grant", async () => {
    const { coordinator, db, dispatches, reasons } = request(1);
    await coordinator.verifyContextGuards({
      guards: { valid: { sql: "SELECT 0", params: [] } },
      followUpBudget: { additionalTrips: 1, reason: "follow-up" },
    });
    const nested = coordinator.withAdditionalBudget(1, "private", async () => {
      await db.query("SELECT 1");
      await db.query("SELECT 3");
    });
    await Promise.all([nested, db.query("SELECT 2")]);
    expect(dispatches).toEqual([["SELECT 0"], ["SELECT 1", "SELECT 2"], ["SELECT 3"]]);
    expect(reasons()).toEqual([undefined, "follow-up", "private"]);
  });
});
