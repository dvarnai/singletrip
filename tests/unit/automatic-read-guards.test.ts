import { describe, expect, it, vi } from "vitest";
import {
  GuardRejectedError,
  RoundTripBudgetExceededError,
  SingleTripCoordinator,
  UnsupportedCapabilityError,
} from "singletrip";
import type { SessionOptions } from "singletrip";
import { createPgSession, pgSql } from "singletrip/pg";
import type { PgDriverClient } from "singletrip/pg";

const cell = '{"names":["id"],"types":"0000000100000017ffffffff"}\n(5)';
const denied = { rows: [[false, [false], null]] };
const permit = { rows: [[true, [true], cell]] };

function request(sessionOptions: SessionOptions = {}) {
  const query = vi.fn<PgDriverClient["query"]>(() => Promise.resolve(permit));
  const session = createPgSession({ client: { query }, sessionOptions });
  const read = () => session.db.query("SELECT id FROM items WHERE id = $1", [5]);
  const register = () => {
    session.addContextGuard("auth:session", pgSql`SELECT 1 WHERE ${17} = 17`);
  };
  return { query, session, read, register };
}

describe("Pending context guards on the ordinary read queue", () => {
  it("binds once for pool, callback and direct readers and keeps the one-trip budget", async () => {
    const { query, session, read, register } = request();
    register();
    expect(query).not.toHaveBeenCalled();
    const lease = await session.db.asPgPool().connect();
    const sql = "SELECT id FROM items WHERE id = $1";
    const callback = vi.fn();
    const values = [5];
    const a = session.db.query(sql, values, callback);
    values[0] = 9;
    const b = lease.query(sql, [5]);
    lease.release();
    const [result] = await Promise.all([a, b, read()]);
    expect(result.rows).toEqual([{ id: 5 }]);
    expect(callback).toHaveBeenCalledExactlyOnceWith(null, result);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ values: [17, 5] }),
    );
    expect(session.metrics()).toMatchObject({
      maxRoundTrips: 1,
      roundTripsUsed: 1,
      logicalStatements: 4,
      statementsExecuted: 2,
      deduplicatedStatements: 2,
      history: [{ kind: "read-fused", labels: ["guard:auth:session", "select:items"] }],
    });
    await expect(read()).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("rejects all readers and callbacks before delivering, parsing, or retrying", async () => {
    const { query, session, read, register } = request();
    register();
    query.mockResolvedValueOnce({ rows: [[false, [false], cell, cell]] });
    const callback = vi.fn();
    const parser = vi.fn(() => Number);
    const a = session.db.query(
      { text: "SELECT 5 AS id", types: { getTypeParser: parser } },
      callback,
    );
    const results = await Promise.all([a, read()].map((p) => p.catch((e: unknown) => e)));
    expect(results[0]).toBeInstanceOf(GuardRejectedError);
    expect(results[0]).toMatchObject({ status: 401, failedGuards: ["auth:session"] });
    expect(results[1]).toBe(results[0]);
    expect(callback).toHaveBeenCalledExactlyOnceWith(results[0]);
    expect(parser).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("treats a caller-supplied guard label as an ordinary protected read", async () => {
    const { query, session, register } = request();
    register();
    query.mockResolvedValueOnce(denied);
    const decodeRows = vi.fn();
    await expect(
      session.coordinator.enqueueRead({
        label: "guard:auth:session",
        payload: pgSql`SELECT 5`,
        decodeRows,
      }),
    ).rejects.toBeInstanceOf(GuardRejectedError);
    expect(decodeRows).not.toHaveBeenCalled();
    expect(query.mock.calls[0]?.[0].values).toEqual([17]);
  });

  it("validates a duplicate follower before removing it from the statement", async () => {
    const { query, session, register } = request();
    register();
    const a = session.db.query("SELECT id FROM items WHERE id=$1", [5]);
    const b = session.db.query("SELECT id FROM items WHERE id=$1 /* annotation */", [5]);
    await Promise.all(
      [a, b].map((p) => expect(p).rejects.toBeInstanceOf(UnsupportedCapabilityError)),
    );
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("never dispatches a guarded read through a connector without guard support", async () => {
    const executeReadBatch = vi.fn(() => Promise.resolve([]));
    const coordinator = new SingleTripCoordinator({
      dialectName: "test",
      capabilities: {
        supportsReadFusion: true,
        supportsAtomicMutationPlan: false,
        supportsReturning: false,
      },
      executeReadBatch,
      executeMutationPlan() {
        throw new Error("unexpected mutation");
      },
    });
    coordinator.addContextGuard("active", pgSql`SELECT 1`);
    await expect(
      coordinator.enqueueRead({
        label: "direct",
        payload: pgSql`SELECT 1`,
        decodeRows: () => true,
      }),
    ).rejects.toThrow(/guarded direct reads/u);
    expect(executeReadBatch).not.toHaveBeenCalled();
    expect(coordinator.metrics().roundTripsUsed).toBe(0);
  });

  it.each([true, false])(
    "keeps a scoped allowance isolated (scoped first = %s)",
    async (scopedFirst) => {
      const { query, session, read, register } = request({ maxRoundTrips: 0 });
      register();
      const scoped = () => session.withAdditionalBudget(1, "guarded read", read);
      const [a, b] = scopedFirst ? [scoped(), read()] : [read(), scoped()];
      await Promise.all([
        expect(scopedFirst ? a : b).resolves.toMatchObject({ rows: [{ id: 5 }] }),
        expect(scopedFirst ? b : a).rejects.toBeInstanceOf(RoundTripBudgetExceededError),
      ]);
      expect(query).toHaveBeenCalledTimes(1);
      expect(session.metrics().history[0]?.allowanceReason).toBe("guarded read");
      expect(query.mock.calls[0]?.[0].values).toEqual([17, 5]);
    },
  );

  it("rejects a guard that registers another check while being normalized", async () => {
    const { query, session, read, register } = request();
    session.addContextGuard("permission:read", {
      toSQL() {
        register();
        return { sql: "SELECT 1", params: [] };
      },
    });
    await expect(read()).rejects.toThrow(/Context guards changed/u);
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("rejects a coalesced lookup if its pending check was replaced before loading", async () => {
    const { query, session, register } = request();
    session.addContextGuard("auth:session", pgSql`SELECT 1 WHERE FALSE`);
    const loader = vi.fn(() => Promise.resolve(new Map([[1, 5]])));
    const result = session.coalesce("items", 1, loader);
    register();
    await expect(result).rejects.toThrow(/Context guards changed/u);
    expect(loader).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("retains a queued read's guard when a snapshot write arrives after replacement", async () => {
    const { query, session, read, register } = request({
      batchIndependentWrites: true,
      allowPreWriteSnapshotReads: true,
    });
    session.addContextGuard("auth:session", pgSql`SELECT 1 WHERE FALSE`);
    const snapshot = read();
    register();
    const write = session.db.query("DELETE FROM jobs WHERE id = 5");
    await Promise.all(
      [snapshot, write].map((p) => expect(p).rejects.toThrow(/Context guards changed/u)),
    );
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });
});

describe("Explicit guard outcomes and automatic reads", () => {
  it("executes a shared guard builder only once in a mixed read window", async () => {
    const { query, session, read } = request();
    const toSQL = vi.fn(() => ({ sql: "SELECT 1 WHERE $1 = 17", params: [17] }));
    session.addContextGuard("active", { toSQL });
    const [checked, direct] = await Promise.all([
      session.readWithGuards({}, read),
      read(),
    ]);
    expect(checked).toMatchObject({ ok: true, data: { rows: [{ id: 5 }] } });
    expect(direct.rows).toEqual([{ id: 5 }]);
    expect(toSQL).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0].values).toEqual([17, 5]);
    expect(session.metrics().history[0]?.labels).toEqual([
      "guard:active",
      "select:items",
    ]);
  });

  it("does not mistake a route guard for a context registration with the same name", async () => {
    const { query, session, read, register } = request();
    register();
    const empty = cell.slice(0, cell.indexOf("\n") + 1);
    query.mockResolvedValueOnce({ rows: [[true, [true], empty, cell]] });
    const [checked, direct] = await Promise.all([
      session.readWithGuards({ "auth:session": pgSql`SELECT 1 WHERE FALSE` }, read),
      read(),
    ]);
    expect(checked).toEqual({ ok: false, failedGuards: ["auth:session"] });
    expect(direct.rows).toEqual([{ id: 5 }]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("rechecks pending guards when an explicit loader reaches a later window", async () => {
    const { query, session, read, register } = request({ maxRoundTrips: 2 });
    register();
    query.mockResolvedValueOnce({ rows: [[1]] }).mockResolvedValueOnce(denied);
    let release: () => void = () => {
      throw new Error("loader has not started");
    };
    const pause = new Promise<void>((ready) => {
      release = () => {
        ready();
      };
    });
    const outcome = session.readWithGuards({}, async () => {
      await pause;
      return read();
    });
    await vi.waitFor(() => {
      expect(query).toHaveBeenCalledTimes(1);
    });
    release();
    expect(await outcome).toEqual({ ok: false, failedGuards: ["auth:session"] });
    expect(query.mock.calls[1]?.[0].values).toEqual([17, 5]);
    expect(session.metrics().roundTripsUsed).toBe(2);
  });

  it("checks the captured explicit binds when a direct read joins later", async () => {
    const { query, session, read } = request();
    const params = [2];
    session.addContextGuard("active", { sql: "SELECT 1 WHERE $1 = 1", params });
    query.mockResolvedValueOnce(denied);
    const explicit = session.readWithGuards({}, read);
    params[0] = 1;
    await Promise.all([
      expect(read()).rejects.toBeInstanceOf(GuardRejectedError),
      expect(explicit).resolves.toEqual({ ok: false, failedGuards: ["active"] }),
    ]);
    expect(query.mock.calls[0]?.[0].values).toEqual([2, 5]);
  });

  it("refuses to choose between different snapshots of one registered check", async () => {
    const { query, session, read } = request();
    let value = 2;
    session.addContextGuard("active", {
      toSQL: () => ({ sql: "SELECT 1 WHERE $1 = 1", params: [value--] }),
    });
    const calls = [
      session.readWithGuards({}, read),
      session.verifyContextGuards(),
      read(),
    ];
    await Promise.all(
      calls.map((p) => expect(p).rejects.toThrow(/Context guards changed/u)),
    );
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("rejects a missing parameter even when another caller supplied it", async () => {
    const { query, session, read } = request();
    const params: number[] = [];
    params.length = 1;
    session.addContextGuard("active", { sql: "SELECT 1 WHERE $1 = 1", params });
    const first = session.readWithGuards({}, read);
    params[0] = 1;
    const calls = [first, session.verifyContextGuards(), read()];
    await Promise.all(
      calls.map((p) => expect(p).rejects.toThrow(/Context guards changed/u)),
    );
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("propagates a denial originating on a different session", async () => {
    const { session } = request();
    const other = request();
    other.register();
    other.query.mockResolvedValueOnce(denied);
    await expect(session.readWithGuards({}, other.read)).rejects.toBeInstanceOf(
      GuardRejectedError,
    );
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("preserves unrelated guard errors thrown by explicit loaders", async () => {
    const { session } = request();
    const error = new GuardRejectedError(["domain:manual"]);
    await expect(session.readWithGuards({}, () => Promise.reject(error))).rejects.toBe(
      error,
    );
  });
});
