import { describe, expect, it, vi } from "vitest";
import {
  GuardRejectedError,
  InteractiveTransactionForbiddenError,
  RoundTripBudgetExceededError,
} from "singletrip";
import type { ExecutionPlan, QuerySession, SessionOptions } from "singletrip";
import { createPgSession, pgSql } from "singletrip/pg";
import type { PgDriverClient, PgSingleTripSession } from "singletrip/pg";

function request(sessionOptions: SessionOptions = {}) {
  const query = vi.fn<PgDriverClient["query"]>(() => Promise.resolve({ rows: [] }));
  const session = createPgSession({ client: { query }, sessionOptions });
  return { session, query, db: session.db };
}

function load(session: QuerySession<PgSingleTripSession>) {
  return session.db.query("SELECT id FROM books WHERE id = $1", ["private-bind"]);
}

describe("Session execution plans", () => {
  it("observes one flush with two callers and returns isolated snapshots without running queries", async () => {
    const { session, query } = request();
    query.mockResolvedValueOnce({ rows: [{ id: "private-result" }] });
    const first = load(session);
    const second = load(session);
    expect(session.inspectPlan().attempts).toEqual([]);
    await Promise.all([first, second]);
    const plan: ExecutionPlan = session.inspectPlan();
    expect(plan).toMatchObject({
      maxRoundTrips: 1,
      roundTripsUsed: 1,
      omittedAttempts: 0,
      attempts: [
        {
          source: "reads",
          trip: 1,
          status: "completed",
          operations: [
            { kind: "read", label: "select:books" },
            { kind: "read", label: "select:books" },
          ],
          optimizations: [{ kind: "deduplication", operations: [0, 1] }],
        },
      ],
    });
    expect(JSON.stringify(plan)).not.toMatch(/SELECT id|private-|\$1/u);
    const attempt = plan.attempts[0];
    Object.assign(attempt?.operations[0] ?? {}, { label: "changed" });
    Object.assign(attempt?.optimizations[0]?.operations ?? [], { 0: 25 });
    expect(session.inspectPlan().attempts[0]?.operations[0]?.label).toBe("select:books");
    expect(session.inspectPlan().attempts[0]?.optimizations[0]?.operations).toEqual([
      0, 1,
    ]);
    expect(request().session.inspectPlan().attempts).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("separates refused attempts from charged trips and never copies budget reasons", async () => {
    const { session, db, query } = request();
    await load(session);
    await expect(load(session)).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    await session.withAdditionalBudget(1, "private-purpose", () => db.query("SELECT 1"));
    expect(session.inspectPlan().attempts).toMatchObject([
      { trip: 1, status: "completed" },
      {
        trip: null,
        status: "rejected",
        diagnostic: {
          code: "budget_exceeded",
        },
      },
      { trip: 2, status: "completed" },
    ]);
    expect(session.inspectPlan().attempts[1]?.diagnostic?.hint).toContain("Promise.all");
    expect(JSON.stringify(session.inspectPlan())).not.toContain("private-purpose");
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("tracks dispatch order independently of completion and preserves a driver failure", async () => {
    const { session, db, query } = request({ maxRoundTrips: 2 });
    let fail: ((reason: unknown) => void) | undefined;
    query.mockReturnValueOnce(
      new Promise<never>((_resolve, reject) => {
        fail = reject;
      }),
    );
    const first = db.query("DELETE FROM books WHERE id=$1", ["private-value"]);
    query.mockResolvedValueOnce({ rows: [[true, [], []]] });
    await db.query("DELETE FROM books WHERE id=$1", ["two"]);
    const inFlight = session.inspectPlan();
    expect(inFlight.attempts).toMatchObject([
      { trip: 1, status: "pending" },
      { trip: 2, status: "completed" },
    ]);
    const failure = new Error("private-error");
    fail?.(failure);
    await expect(first).rejects.toBe(failure);
    expect(inFlight.attempts[0]?.status).toBe("pending");
    expect(session.inspectPlan().attempts).toMatchObject([
      {
        trip: 1,
        source: "writes",
        status: "failed",
        diagnostic: { code: "query_failed" },
      },
      { trip: 2, source: "writes", status: "completed" },
    ]);
    expect(JSON.stringify(session.inspectPlan())).not.toContain("private-");
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("does not mask arbitrary thrown values or invoke a message getter", async () => {
    const { session, query } = request({ maxRoundTrips: 2 });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const get = vi.fn(() => "private-error");
    for (const reason of [
      revoked.proxy,
      Object.defineProperty(new Error(), "message", { get }),
    ]) {
      query.mockRejectedValueOnce(reason);
      const result = await Promise.allSettled([load(session)]);
      expect(result[0].status === "rejected" && Object.is(result[0].reason, reason)).toBe(
        true,
      );
    }
    expect(get).not.toHaveBeenCalled();
    expect(session.inspectPlan().attempts.map((a) => a.status)).toEqual([
      "failed",
      "failed",
    ]);
  });

  it("rejects every protected reader with the original driver failure even for a revoked proxy", async () => {
    const { session, db, query } = request();
    session.addContextGuard("auth:session", pgSql`SELECT id FROM books`);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    query.mockRejectedValueOnce(proxy);
    const results = await Promise.allSettled([
      load(session),
      session.readWithGuards({}, () => db.query("SELECT id FROM books")),
    ]);
    expect(
      results.every(
        (result) => result.status === "rejected" && Object.is(result.reason, proxy),
      ),
    ).toBe(true);
    expect(session.inspectPlan().attempts).toMatchObject([{ status: "failed", trip: 1 }]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("reports denial without retaining a free-text guard name, query or parameter", async () => {
    const { session, query } = request();
    session.addContextGuard(
      "private guard name",
      pgSql`SELECT id FROM books WHERE id=${"private-data"}`,
    );
    query.mockResolvedValueOnce({ rows: [[false, [false], null]] });
    await expect(load(session)).rejects.toBeInstanceOf(GuardRejectedError);
    expect(session.inspectPlan().attempts).toMatchObject([
      {
        status: "denied",
        trip: 1,
        failedGuards: ["[redacted]"],
        diagnostic: { code: "guard_rejected" },
        operations: [{ kind: "guard", label: "[redacted]" }, { kind: "read" }],
      },
    ]);
    expect(JSON.stringify(session.inspectPlan())).not.toContain("private");
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("explains an invalid window once even though both callers are rejected", async () => {
    const { session, db, query } = request({ batchIndependentWrites: true });
    const results = await Promise.allSettled([
      load(session),
      db.query("DELETE FROM books WHERE id=$1", ["1"]),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(session.inspectPlan()).toMatchObject({
      roundTripsUsed: 0,
      attempts: [
        {
          source: "writes",
          status: "rejected",
          trip: null,
          operations: [{ kind: "write" }, { kind: "read" }],
          diagnostic: { code: "mixed_read_write" },
        },
      ],
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("records the refused callback write independently of its guard check", async () => {
    const { session, db, query } = request();
    await expect(
      session.readWithGuards({ exists: pgSql`SELECT id FROM books` }, () =>
        db.query("DELETE FROM books"),
      ),
    ).rejects.toThrow(/guarded read callback/u);
    const refused = session.inspectPlan().attempts.find((a) => a.source === "driver");
    expect(refused).toMatchObject({
      trip: null,
      status: "rejected",
      diagnostic: { code: "guarded_callback_write" },
    });
    expect(query.mock.calls.every(([config]) => !config.text.includes("DELETE"))).toBe(
      true,
    );
  });

  it("bounds even repeated driver refusals without touching the one-trip allowance", async () => {
    const { session, db, query } = request();
    for (let i = 0; i < 66; i++) {
      await expect(db.query("BEGIN")).rejects.toBeInstanceOf(
        InteractiveTransactionForbiddenError,
      );
    }
    const plan = session.inspectPlan();
    expect(plan.attempts).toHaveLength(64);
    expect(plan.omittedAttempts).toBe(2);
    expect(plan.attempts[0]).toMatchObject({
      source: "driver",
      trip: null,
      status: "rejected",
      diagnostic: { code: "interactive_transaction" },
    });
    expect(plan.roundTripsUsed).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});
