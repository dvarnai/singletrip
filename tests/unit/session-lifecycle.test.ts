import { describe, expect, it, vi } from "vitest";
import {
  createPgSession,
  PostgresConnector,
  SingleTripPgClient,
} from "../../src/connectors/pg/index.ts";
import { RoundTripBudgetExceededError, SingleTripCoordinator } from "../../src/index.ts";

function trackedSession(maxRoundTrips = 1) {
  const query = vi.fn(() => Promise.resolve({ rows: [[1]] }));
  const session = createPgSession({
    client: { query },
    sessionOptions: { maxRoundTrips },
  });
  return { session, query };
}

describe("Read batch lifecycle", () => {
  it("does not poll idle checkouts or block direct reads behind a held lease", async () => {
    const { session, query } = trackedSession();
    // Drain a bounded queue so a regression fails without starving the test runner.
    const queue: VoidFunction[] = [];
    const spy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((fn) => {
      queue.push(fn);
    });
    try {
      const lease = await session.db.asPgPool().connect();
      expect(queue).toHaveLength(0);
      const pending = session.db.query("SELECT 1");
      for (let tick = 0; tick < 32 && queue.length > 0; tick += 1) {
        queue.shift()?.();
      }
      expect(queue).toHaveLength(0);
      expect(query).toHaveBeenCalledTimes(1);
      await pending;
      lease.release();
      expect(session.metrics().roundTripsUsed).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("combines a direct read and a leased client query within the batch window", async () => {
    const { session, query } = trackedSession();
    const direct = session.db.query("SELECT 1");
    const lease = await session.db.asPgPool().connect();
    await Promise.all([direct, lease.query("SELECT 1")]);
    lease.release();
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics()).toMatchObject({ roundTripsUsed: 1, logicalStatements: 2 });
  });

  it.each(["throw", "reject"])(
    "settles all waiters when a loader fails via %s",
    async (failure) => {
      const { session, query } = trackedSession();
      const error = new Error("loader failed");
      const broken = () => {
        if (failure === "throw") {
          throw error;
        }
        return Promise.reject(error);
      };
      const results = await Promise.allSettled([
        session.coalesce("bad", 1, broken),
        session.coalesce("bad", 1, broken),
        session.coalesce("bad", 2, broken),
        session.coalesce("other", 1, () => Promise.resolve(new Map([[1, "ok"]]))),
      ]);
      expect(results).toEqual([
        { status: "rejected", reason: error },
        { status: "rejected", reason: error },
        { status: "rejected", reason: error },
        { status: "fulfilled", value: "ok" },
      ]);
      expect(session.metrics().roundTripsUsed).toBe(0);
      await session.db.query("SELECT 1");
      expect(query).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects all readers after a driver failure and charges the attempt once", async () => {
    const { session, query } = trackedSession();
    const error = new Error("driver failed");
    query.mockRejectedValueOnce(error);
    const results = await Promise.allSettled([
      session.db.query("SELECT 1"),
      session.db.query("SELECT 2"),
    ]);
    expect(results).toEqual([
      { status: "rejected", reason: error },
      { status: "rejected", reason: error },
    ]);
    await expect(session.db.query("SELECT 3")).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("rejects all readers after a preparation error and preserves the unused trip", async () => {
    const query = vi.fn(() => Promise.resolve({ rows: [[1]] }));
    const connector = new PostgresConnector({ query });
    const error = new Error("Cannot canonicalize");
    vi.spyOn(connector, "canonicalizeRead").mockImplementationOnce(() => {
      throw error;
    });
    const coordinator = new SingleTripCoordinator(connector);
    const client = new SingleTripPgClient(coordinator);
    const results = await Promise.allSettled([
      client.query("SELECT 1"),
      client.query("SELECT 2"),
    ]);
    expect(results).toEqual([
      { status: "rejected", reason: error },
      { status: "rejected", reason: error },
    ]);
    expect(query).not.toHaveBeenCalled();
    expect(coordinator.metrics().roundTripsUsed).toBe(0);
    await client.query("SELECT 3");
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("Callback-scoped round-trip allowances", () => {
  it.each(["return", "throw"])("expires unused credit on %s", async (outcome) => {
    const { session, query } = trackedSession();
    await session.db.query("SELECT 1");
    const action = session.withAdditionalBudget(1, "optional work", () => {
      if (outcome === "throw") {
        throw new Error("cancelled");
      }
      return Promise.resolve(7);
    });
    if (outcome === "throw") {
      await expect(action).rejects.toThrow("cancelled");
    } else {
      await expect(action).resolves.toBe(7);
    }
    expect(session.metrics().maxRoundTrips).toBe(1);
    await expect(session.db.query("SELECT 2")).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("consumes ordinary trips first and drops only unused credits on rejection", async () => {
    const { session, query } = trackedSession();
    await expect(
      session.withAdditionalBudget(3, "partial", async () => {
        await session.db.query("SELECT 1");
        await session.db.query("SELECT 2");
        expect(session.metrics().maxRoundTrips).toBe(4);
        throw new Error("failed after dispatch");
      }),
    ).rejects.toThrow("failed after dispatch");
    expect(session.metrics()).toMatchObject({ roundTripsUsed: 2, maxRoundTrips: 2 });
    await expect(session.db.query("SELECT 3")).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("restores the parent allowance after a partially spent nested scope", async () => {
    const { session, query } = trackedSession();
    await session.db.query("SELECT 1");
    await session.withAdditionalBudget(1, "outer", async () => {
      await session.withAdditionalBudget(2, "inner", () => session.db.query("SELECT 2"));
      expect(session.metrics().maxRoundTrips).toBe(3);
      await session.db.query("SELECT 3");
      await expect(session.db.query("SELECT 4")).rejects.toBeInstanceOf(
        RoundTripBudgetExceededError,
      );
    });
    expect(session.metrics().history.map((trip) => trip.allowanceReason)).toEqual([
      undefined,
      "inner",
      "outer",
    ]);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("isolates pending callbacks from unrelated work on the same session", async () => {
    const { session, query } = trackedSession();
    await session.db.query("SELECT 1");
    let resume: () => void = () => {
      throw new Error("callback did not start");
    };
    const scoped = session.withAdditionalBudget(1, "paused", async () => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      await session.db.query("SELECT 2");
    });
    expect(session.metrics().maxRoundTrips).toBe(1);
    await expect(session.db.query("SELECT 3")).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    resume();
    await scoped;
    expect(session.metrics().history[1]?.allowanceReason).toBe("paused");
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("keeps explicitly granted follow-up trips separate from callback credits", async () => {
    const { session, query } = trackedSession();
    await session.verifyContextGuards({
      guards: { valid: { sql: "SELECT 1", params: [] } },
      followUpBudget: { additionalTrips: 1, reason: "follow-up" },
    });
    await session.withAdditionalBudget(2, "legacy", () => session.db.query("SELECT 2"));
    expect(session.metrics().maxRoundTrips).toBe(3);
    await session.db.query("SELECT 3");
    expect(session.metrics().history.map((trip) => trip.allowanceReason)).toEqual([
      undefined,
      "legacy",
      "follow-up",
    ]);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("attributes the next unscoped trip to its follow-up grant even with base trips left", async () => {
    const { session } = trackedSession(2);
    await session.verifyContextGuards({
      guards: { valid: { sql: "SELECT 1", params: [] } },
      followUpBudget: { additionalTrips: 1, reason: "follow-up" },
    });
    await session.db.query("SELECT 2");
    await session.db.query("SELECT 3");
    expect(session.metrics().history.map((trip) => trip.allowanceReason)).toEqual([
      undefined,
      "follow-up",
      undefined,
    ]);
  });
});
