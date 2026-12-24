import { describe, expect, it, vi } from "vitest";
import { createPgSession, pgSql } from "../../src/connectors/pg/index.ts";
import { RoundTripBudgetExceededError } from "../../src/index.ts";

const guard = { route: pgSql`SELECT 1` };
const change =
  "WITH edited AS (UPDATE jobs SET active = true RETURNING id) SELECT id FROM edited";

function setup(maxRoundTrips = 1) {
  const query = vi.fn(() => Promise.resolve({ rows: [{ id: 1 }] }));
  const session = createPgSession({
    client: { query },
    sessionOptions: { maxRoundTrips },
  });
  return { session, query };
}

function gate() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

describe("Guarded read callback scopes", () => {
  it("blocks a write after an await in an eager verification loader", async () => {
    const { session, query } = setup();
    const checking = session.verifyContextGuards({
      guards: guard,
      load: async () => {
        await Promise.resolve();
        return session.db.query("DELETE FROM jobs");
      },
    });
    await expect(checking).rejects.toThrow("guarded read callback");
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ text: "SELECT 1" }));
  });

  it("carries the restriction into a coalesced loader", async () => {
    const { session, query } = setup();
    const load = () =>
      session.coalesce("jobs", 1, async () => {
        await session.db.query(change);
        return new Map([[1, 1]]);
      });
    await expect(session.readWithGuards(guard, load)).rejects.toThrow(
      "guarded read callback",
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ text: "SELECT 1" }));
  });

  it("isolates unrelated callers on the same coordinator while the guarded callback awaits", async () => {
    const { session, query } = setup(2);
    const ready = gate();
    const checking = session.readWithGuards(guard, async () => {
      await ready.promise;
      return session.db.query(change);
    });
    await session.db.query(change);
    ready.resolve();
    await expect(checking).rejects.toThrow("guarded read callback");
    expect(query).toHaveBeenCalledTimes(2);
    expect(session.metrics().roundTripsUsed).toBe(2);
  });

  it("keeps restrictions local to the guarded coordinator", async () => {
    const { session: caller } = setup();
    const { session: separate } = setup();
    const result = await caller.readWithGuards(guard, () => separate.db.query(change));
    expect(result).toMatchObject({ ok: true, data: { rows: [{ id: 1 }] } });
    expect(caller.metrics().roundTripsUsed).toBe(1);
    expect(separate.metrics().roundTripsUsed).toBe(1);
  });

  it("cannot borrow a concurrent allowance for a standalone write", async () => {
    const { session, query } = setup(0);
    const ready = gate();
    const scoped = session.withAdditionalBudget(1, "approved", async () => {
      await ready.promise;
      return session.db.query(change);
    });
    await expect(session.db.query(change)).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    expect(query).not.toHaveBeenCalled();
    ready.resolve();
    await scoped;
    expect(session.metrics().history[0]?.allowanceReason).toBe("approved");
    expect(query).toHaveBeenCalledTimes(1);
  });
});
