import { describe, expect, it, vi } from "vitest";
import {
  RoundTripBudgetExceededError,
  SingleTripCoordinator,
  UnsupportedCapabilityError,
} from "singletrip";
import type { SessionOptions } from "singletrip";
import { createPgSession, pgSql, SingleTripPgClient } from "singletrip/pg";
import type { PgDriverClient } from "singletrip/pg";

const options = { batchIndependentWrites: true, allowPreWriteSnapshotReads: true };
const select = "SELECT balance FROM accounts WHERE id=$1";
const debit = "UPDATE accounts SET balance = balance - $1 WHERE id=$2";
const records = '{"names":["balance"],"types":"0000000100000017ffffffff"}\n(8)';

function setup(sessionOptions: SessionOptions = options) {
  const query = vi.fn<PgDriverClient["query"]>(({ text }) =>
    Promise.resolve({
      rows: text.startsWith("WITH ") ? [[true, [], "1", records]] : [[1]],
    }),
  );
  const session = createPgSession({ client: { query }, sessionOptions });
  const read = () => session.db.query(select, [1]);
  const write = () => session.db.query(debit, [3, 1]);
  return { session, read, write, query };
}

async function refused(calls: readonly Promise<unknown>[], reason: RegExp) {
  await Promise.all(calls.map((call) => expect(call).rejects.toThrow(reason)));
}

describe("Pre-write snapshot opt-in", () => {
  it("requires both opt-ins", () => {
    expect(() => setup({ allowPreWriteSnapshotReads: true })).toThrow(
      /requires batchIndependentWrites/u,
    );
    expect(() =>
      setup({ batchIndependentWrites: false, allowPreWriteSnapshotReads: true }),
    ).toThrow(/requires batchIndependentWrites/u);
  });

  it("keeps ordinary read-only batches on the deduplicating read path", async () => {
    const { session, query, read } = setup();
    await Promise.all([read(), read()]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0].text).toBe(select);
    expect(session.metrics()).toMatchObject({
      roundTripsUsed: 1,
      logicalStatements: 2,
      deduplicatedStatements: 1,
    });
  });

  it("retains read parameters and includes both calls in one trip", async () => {
    const { session, query, write } = setup();
    const params = [1];
    const pending = session.db.query(select, params);
    params[0] = 100;
    const [before, changed] = await Promise.all([pending, write()]);
    expect(query.mock.calls[0]?.[0].values).toEqual([3, 1, 1]);
    expect(before.rows).toEqual([{ balance: 8 }]);
    expect(changed.rowCount).toBe(1);
    expect(session.metrics().history).toEqual([
      {
        index: 1,
        kind: "mutation-plan",
        statementCount: 2,
        labels: ["mutate:update:accounts", "select:accounts"],
      },
    ]);
  });

  it("isolates a throwing read parser after dispatch", async () => {
    const { session, query, write } = setup();
    const bad = session.db.query({
      text: select,
      values: [1],
      types: {
        getTypeParser: () => () => {
          throw new Error("Broken parser");
        },
      },
    });
    await Promise.all([
      expect(bad).rejects.toThrow("Broken parser"),
      expect(write()).resolves.toMatchObject({ rowCount: 1 }),
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("refuses a guarded read as a sibling, including an explicit guard without pending context guards", async () => {
    const { session, read, write, query } = setup();
    const checked = session.readWithGuards({ active: pgSql`SELECT 1` }, read);
    await refused([checked, write()], /Guarded reads/u);
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("retains the guarded loader marker after the guard itself has already dispatched", async () => {
    const { session, read, write, query } = setup({ ...options, maxRoundTrips: 2 });
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((ready) => {
      resolve = ready;
    });
    const checked = session.readWithGuards({ active: pgSql`SELECT 1` }, async () => {
      await promise;
      return read();
    });
    await vi.waitFor(() => {
      expect(query).toHaveBeenCalledTimes(1);
    });
    resolve();
    await refused([checked, write()], /Guarded reads/u);
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("rechecks pending context guards even after both calls have started", async () => {
    const { session, read, write, query } = setup();
    const both = [read(), write()];
    session.addContextGuard("blocked", pgSql`SELECT 1 WHERE FALSE`);
    query.mockResolvedValueOnce({ rows: [[false, [false], null, null]] });
    await Promise.all(
      both.map((call) =>
        expect(call).rejects.toMatchObject({
          name: "GuardRejectedError",
          failedGuards: ["blocked"],
        }),
      ),
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().history[0]?.labels).toEqual([
      "guard:blocked",
      "mutate:update:accounts",
      "select:accounts",
    ]);
  });

  it("counts snapshot reads before any deduplication toward the 100-statement limit", async () => {
    const { read, write, query, session } = setup();
    await refused([write(), ...Array.from({ length: 100 }, read)], /at most 100/u);
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  for (const scopedRead of [true, false]) {
    it(`cannot borrow a private grant (read scoped = ${String(scopedRead)})`, async () => {
      const { session, query, read, write } = setup({ ...options, maxRoundTrips: 0 });
      const scoped = session.withAdditionalBudget(
        1,
        "private",
        scopedRead ? read : write,
      );
      const unscoped = scopedRead ? write() : read();
      await Promise.all(
        [scoped, unscoped].map((call) =>
          expect(call).rejects.toBeInstanceOf(RoundTripBudgetExceededError),
        ),
      );
      expect(query).not.toHaveBeenCalled();
      expect(session.metrics().roundTripsUsed).toBe(0);
      await session.withAdditionalBudget(1, "common", () =>
        Promise.all([read(), write()]),
      );
      expect(session.metrics().history[0]?.allowanceReason).toBe("common");
      expect(query).toHaveBeenCalledTimes(1);
    });
  }

  it("honors the one-trip default after a mixed group", async () => {
    const { read, write, query } = setup();
    await Promise.all([read(), write()]);
    await expect(read()).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

it("requires a connector that explicitly supports snapshot reads", async () => {
  const dispatch = vi.fn(() =>
    Promise.resolve({ ok: true, failedGuards: [], stepRows: {} }),
  );
  const coordinator = new SingleTripCoordinator(
    {
      dialectName: "other",
      capabilities: {
        supportsReadFusion: true,
        supportsAtomicMutationPlan: true,
        supportsReturning: true,
      },
      assertIndependentWrites: () => undefined,
      executeReadBatch: () => Promise.resolve([]),
      executeMutationPlan: dispatch,
    },
    options,
  );
  const db = new SingleTripPgClient(coordinator);
  await Promise.all(
    [db.query(select, [1]), db.query(debit, [3, 1])].map((call) =>
      expect(call).rejects.toBeInstanceOf(UnsupportedCapabilityError),
    ),
  );
  expect(dispatch).not.toHaveBeenCalled();
  expect(coordinator.metrics().roundTripsUsed).toBe(0);
});
