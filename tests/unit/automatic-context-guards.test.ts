import { describe, expect, it, vi } from "vitest";
import { GuardRejectedError, RoundTripBudgetExceededError } from "singletrip";
import { createPgSession, pgSql } from "singletrip/pg";
import type { PgDriverClient } from "singletrip/pg";

const update = "UPDATE stock SET units = $1 WHERE id = $2";

function request(batchIndependentWrites = false) {
  const query = vi.fn<PgDriverClient["query"]>(() =>
    Promise.resolve({ rows: [[true, [true], "1"]] }),
  );
  const session = createPgSession({
    client: { query },
    sessionOptions: { batchIndependentWrites },
  });
  const register = () => {
    session.addContextGuard("auth:session", pgSql`SELECT 1 WHERE ${17} = 17`);
  };
  const write = () => session.db.query(update, [4, 5]);
  return { session, register, query, write };
}

describe("Pending context guards on ordinary writes", () => {
  it("dispatches a guarded singleton immediately and keeps the one-trip default", async () => {
    const { session, register, query, write } = request();
    register();
    expect(query).not.toHaveBeenCalled();
    const first = write();
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ values: [17, 4, 5] }),
    );
    await expect(first).resolves.toMatchObject({
      command: "UPDATE",
      rowCount: 1,
      rows: [],
    });
    expect(session.metrics()).toMatchObject({
      maxRoundTrips: 1,
      roundTripsUsed: 1,
      statementsExecuted: 2,
      history: [{ labels: ["guard:auth:session", "mutate:update:stock"] }],
    });
    await expect(write()).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "shares the first failing guard with callbacks and promises (authenticated = %s)",
    async (authenticated) => {
      const { session, register, query } = request(true);
      register();
      session.addContextGuard("permission:edit", pgSql`SELECT 1 WHERE FALSE`);
      query.mockResolvedValueOnce({
        rows: [[false, [authenticated, false], null, null]],
      });
      const callback = vi.fn();
      const a = session.db.query(update, [4, 5], callback);
      const b = session.db.query("INSERT INTO events (label) VALUES ($1)", ["edit"]);
      const errors = await Promise.all([a, b].map((p) => p.catch((err: unknown) => err)));
      expect(errors[0]).toBeInstanceOf(GuardRejectedError);
      expect(errors[0]).toMatchObject({
        failedGuards: [authenticated ? "permission:edit" : "auth:session"],
        status: authenticated ? 403 : 401,
      });
      expect(errors[1]).toBe(errors[0]);
      expect(callback).toHaveBeenCalledExactlyOnceWith(errors[0]);
      expect(query).toHaveBeenCalledTimes(1);
      expect(session.metrics().statementsExecuted).toBe(4);
    },
  );

  it("does not grant a retry or cache a rejection", async () => {
    const { session, register, query, write } = request();
    register();
    query.mockResolvedValueOnce({ rows: [[false, [false], null]] });
    await expect(write()).rejects.toBeInstanceOf(GuardRejectedError);
    await expect(write()).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    await session.withAdditionalBudget(1, "authorized retry", write);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0].values).toEqual([17, 4, 5]);
  });

  it.each([false, true])(
    "respects eager verification (retain = %s)",
    async (retainGuardsForFollowUp) => {
      const { session, register, query, write } = request();
      register();
      query.mockResolvedValueOnce({ rows: [[1]] });
      const verified = await session.verifyContextGuards({
        retainGuardsForFollowUp,
        followUpBudget: { additionalTrips: 1, reason: "save" },
      });
      expect(verified.ok).toBe(true);
      if (!retainGuardsForFollowUp) {
        query.mockResolvedValueOnce({ rows: [[true, [], []]] });
      }
      await write();
      expect(query.mock.calls[1]?.[0].values).toEqual(
        retainGuardsForFollowUp ? [17, 4, 5] : [4, 5],
      );
      expect(session.metrics().history[1]?.allowanceReason).toBe("save");
    },
  );

  it("rejects the entire queued window if a pending guard is replaced", async () => {
    const { session, register, query, write } = request(true);
    session.addContextGuard("auth:session", pgSql`SELECT 1 WHERE FALSE`);
    const first = session.db.query("DELETE FROM events WHERE id = $1", [9]);
    register();
    await Promise.all(
      [first, write()].map((p) => expect(p).rejects.toThrow(/Context guards changed/u)),
    );
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
    await write();
    expect(query.mock.calls[0]?.[0].values).toEqual([17, 4, 5]);
  });

  it("refuses a registration change from a guard builder before charging a trip", async () => {
    const { session, query, write } = request();
    session.addContextGuard("session", {
      toSQL() {
        session.addContextGuard("extra", pgSql`SELECT 1 WHERE FALSE`);
        return { sql: "SELECT 1", params: [] };
      },
    });
    await expect(write()).rejects.toThrow(/Context guards changed/u);
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("refuses a builder that replaces an already verified guard during collection", async () => {
    const { session, register, query, write } = request();
    register();
    query.mockResolvedValueOnce({ rows: [[1]] });
    await session.verifyContextGuards({
      followUpBudget: { additionalTrips: 1, reason: "save" },
    });
    session.addContextGuard("permission:edit", {
      toSQL() {
        register();
        return { sql: "SELECT 1", params: [] };
      },
    });
    await expect(write()).rejects.toThrow(/Context guards changed/u);
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("does not lend an additional allowance to another guarded caller", async () => {
    const { session, query, register, write } = request(true);
    register();
    await write();
    await session.withAdditionalBudget(1, "one additional write", async () => {
      await write();
    });
    const extra = session.withAdditionalBudget(1, "scoped", write);
    const outside = session.db.query("DELETE FROM events WHERE id = $1", [7]);
    await Promise.all(
      [extra, outside].map((p) =>
        expect(p).rejects.toBeInstanceOf(RoundTripBudgetExceededError),
      ),
    );
    expect(query).toHaveBeenCalledTimes(2);
  });
});
