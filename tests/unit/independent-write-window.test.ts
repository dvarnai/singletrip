import { describe, expect, it, vi } from "vitest";
import { createPgSession, pgSql, SingleTripPgClient } from "singletrip/pg";
import type { PgDriverClient } from "singletrip/pg";
import {
  InteractiveTransactionForbiddenError,
  RoundTripBudgetExceededError,
  SingleTripCoordinator,
  UnfusableBarrierError,
  UnsupportedCapabilityError,
} from "singletrip";
import type { SessionOptions, UnifiedFusePlanSpec } from "singletrip";

const insert = "INSERT INTO events (label) VALUES ($1)";

function request(options?: SessionOptions) {
  const query = vi.fn<PgDriverClient["query"]>(({ text, values }) => {
    if (text.startsWith("WITH ")) {
      return Promise.resolve({ rows: [[true, [], ...(values ?? []).map(() => "1")]] });
    }
    return Promise.resolve({ rows: text.startsWith("SELECT") ? [[1]] : [], rowCount: 1 });
  });
  const session = createPgSession({
    client: { query },
    sessionOptions: { batchIndependentWrites: true, ...options },
  });
  const db = session.db;
  const write = (value: string) => db.query(insert, [value]);
  return { session, query, db, write };
}

async function refused(calls: readonly Promise<unknown>[], reason: RegExp) {
  await Promise.all(calls.map((call) => expect(call).rejects.toThrow(reason)));
}

describe("Direct write windows", () => {
  it("keeps the existing separate dispatches and one-trip limit when disabled", async () => {
    const { write, session, query } = request({ batchIndependentWrites: false });
    query.mockResolvedValueOnce({ rows: [[true, [], []]] });
    const first = write("first");
    expect(query).toHaveBeenCalledTimes(1);
    await expect(write("second")).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    await first;
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("coalesces microtasks, pool checkouts and callbacks, copying each parameter list at submission", async () => {
    const { db, session, query, write } = request();
    const values = ["one"];
    const callback = vi.fn();
    const first = db.query(insert, values, callback);
    values[0] = "changed";
    const lease = await db.asPgPool().connect();
    await Promise.resolve();
    const second = lease.query(insert, ["two"]);
    lease.release();
    expect(query).not.toHaveBeenCalled();
    const [result] = await Promise.all([first, second]);
    expect(callback).toHaveBeenCalledExactlyOnceWith(null, result);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ values: ["one", "two"] }),
    );
    expect(session.metrics().history[0]?.labels).toEqual([
      "mutate:insert:events",
      "mutate:insert:events",
    ]);
    await expect(write("later")).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("keeps standalone statements native and charges a separate trip after await", async () => {
    const { db, write, session, query } = request();
    const sql = insert + " ON CONFLICT DO NOTHING";
    await expect(db.query(sql, ["first"])).resolves.toMatchObject({
      rowCount: 1,
      rows: [],
    });
    expect(query.mock.calls[0]?.[0].text).toBe(sql);
    await expect(write("second")).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("rejects 101 entries together and accepts the next 100 without losing budget", async () => {
    const { write, session, query } = request();
    const group = (length: number) => Array.from({ length }, (_, i) => write(String(i)));
    await refused(group(101), /at most 100/u);
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
    expect(await Promise.all(group(100))).toHaveLength(100);
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().statementsExecuted).toBe(100);
  });

  for (const writesFirst of [true, false]) {
    it(`rejects mixed reads and writes before dispatch (writes first = ${String(writesFirst)})`, async () => {
      const { db, write, session, query } = request({ maxRoundTrips: 2 });
      const read = () => db.query("SELECT 1");
      await refused(
        writesFirst ? [write("one"), read()] : [read(), write("one")],
        /cannot share a batch with reads/u,
      );
      expect(query).not.toHaveBeenCalled();
      expect(session.metrics().roundTripsUsed).toBe(0);
      await read();
      await write("separate");
      expect(query).toHaveBeenCalledTimes(2);
    });

    it(`does not let invalid SQL leave a valid sibling behind (writes first = ${String(writesFirst)})`, async () => {
      const { db, write, query } = request();
      const invalid = () =>
        db.query("INSERT INTO jobs (id) VALUES (1); DELETE FROM jobs");
      await refused(
        writesFirst ? [write("one"), invalid()] : [invalid(), write("one")],
        /multiple statements/u,
      );
      const sibling = write("two");
      await expect(db.query("BEGIN")).rejects.toBeInstanceOf(
        InteractiveTransactionForbiddenError,
      );
      await expect(sibling).rejects.toBeInstanceOf(InteractiveTransactionForbiddenError);
      expect(query).not.toHaveBeenCalled();
    });
  }

  it("preserves each driver restriction even when another check rejects the batch", async () => {
    const { db, query, session } = request();
    session.addContextGuard("admission", pgSql`SELECT 1`);
    await Promise.all([
      expect(db.query("BEGIN")).rejects.toBeInstanceOf(
        InteractiveTransactionForbiddenError,
      ),
      expect(
        db.query("UPDATE stock SET units=2; DELETE FROM stock"),
      ).rejects.toBeInstanceOf(UnsupportedCapabilityError),
      expect(db.query(insert, ["restricted"])).rejects.toBeInstanceOf(
        InteractiveTransactionForbiddenError,
      ),
    ]);
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("refuses a concurrent locking read even if its statement starts with WITH", async () => {
    const { db, write, query } = request();
    const locking = db.query(
      "WITH jobs AS (SELECT id FROM tasks FOR UPDATE SKIP LOCKED) SELECT id FROM jobs",
    );
    await refused([locking, write("sibling")], /cannot share a batch with reads/u);
    expect(query).not.toHaveBeenCalled();
  });

  it("never tries to run top-level commands as a sibling CTE", async () => {
    const { write, db, query } = request();
    await refused([write("hello"), db.query("CALL refresh()")], /independent/iu);
    await refused(
      [write("hello"), db.asPgPool().query("CALL refresh()")],
      /direct session client/u,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("rejects both writes when a guard arrives before dispatch", async () => {
    const { write, session, query } = request();
    const calls = [write("one"), write("two")];
    await Promise.resolve();
    session.addContextGuard("member", pgSql`SELECT 1 WHERE FALSE`);
    query.mockResolvedValueOnce({ rows: [[false, [false], null, null]] });
    await refused(calls, /guard check rejected request: \[member\]/iu);
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.metrics().history).toMatchObject([
      {
        labels: ["guard:member", "mutate:insert:events", "mutate:insert:events"],
        statementCount: 3,
      },
    ]);
  });

  it.each(["active", "another"])(
    "does not verify a late guard called %s",
    async (name) => {
      const { session, query, write } = request({ maxRoundTrips: 2 });
      session.addContextGuard("active", pgSql`SELECT 1`);
      const checking = session.verifyContextGuards();
      session.addContextGuard(name, pgSql`SELECT 1 WHERE FALSE`);
      await expect(checking).resolves.toMatchObject({ ok: true });
      query.mockResolvedValueOnce({ rows: [[false, [false], null, null]] });
      await Promise.all(
        [write("one"), write("two")].map((call) =>
          expect(call).rejects.toMatchObject({
            name: "GuardRejectedError",
            failedGuards: [name],
          }),
        ),
      );
      expect(query).toHaveBeenCalledTimes(2);
      expect(query.mock.calls[0]?.[0].text).toBe("SELECT 1");
      expect(query.mock.calls[1]?.[0].text).toContain("SELECT 1 WHERE FALSE");
    },
  );

  it("retains the guarded read restriction even across an await", async () => {
    const { session, write, query } = request();
    const result = session.readWithGuards({ active: pgSql`SELECT 1` }, async () => {
      await Promise.resolve();
      return Promise.all([write("one"), write("two")]);
    });
    await expect(result).rejects.toThrow(/guarded read callback/u);
    expect(query.mock.calls.every(([config]) => config.text === "SELECT 1")).toBe(true);
  });

  it("keeps explicit guarded plans on their own path", async () => {
    const { session, query } = request();
    session.addContextGuard("member", pgSql`SELECT 1`);
    query.mockResolvedValueOnce({ rows: [[false, [false], []]] });
    const result = await session.mutate({
      steps: {
        purge: session.step.raw({
          kind: "delete",
          unguarded: pgSql`DELETE FROM events`,
          guarded: (guard) => pgSql`DELETE FROM events WHERE ${pgSql.raw(guard)}`,
        }),
      },
    });
    expect(result).toEqual({ ok: false, failedGuards: ["member"] });
    expect(query.mock.calls[0]?.[0].text).toContain("_st_guard_summary");
    expect(session.metrics().roundTripsUsed).toBe(1);
  });
});

describe("Independent writes and budget ownership", () => {
  for (const scopedFirst of [true, false]) {
    it(`requires a common grant (scoped first = ${String(scopedFirst)})`, async () => {
      const { session, query, write } = request({ maxRoundTrips: 0 });
      const scoped = () =>
        session.withAdditionalBudget(1, "private", () => write("scoped"));
      const calls = scopedFirst ? [scoped(), write("other")] : [write("other"), scoped()];
      await Promise.all(
        calls.map((call) =>
          expect(call).rejects.toBeInstanceOf(RoundTripBudgetExceededError),
        ),
      );
      expect(query).not.toHaveBeenCalled();
      expect(session.metrics().roundTripsUsed).toBe(0);
    });
  }

  it("spends only the common outer allowance and keeps the inner allowance available", async () => {
    const { session, write, query } = request({ maxRoundTrips: 0 });
    await session.withAdditionalBudget(1, "outer", async () => {
      const inner = session.withAdditionalBudget(1, "inner", async () => {
        await write("one");
        await write("three");
      });
      await Promise.all([inner, write("two")]);
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(session.metrics().history.map((entry) => entry.allowanceReason)).toEqual([
      "outer",
      "inner",
    ]);
  });

  it("does not borrow a grant that expired while waiting for the window", async () => {
    const { session, write, query } = request({ maxRoundTrips: 0 });
    const { detached } = await session.withAdditionalBudget(1, "expired", () =>
      Promise.resolve({
        detached: Promise.all([write("one"), write("two")]),
      }),
    );
    await expect(detached).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    expect(query).not.toHaveBeenCalled();
  });
});

async function compiledWrite(client: SingleTripPgClient) {
  "use singletrip";
  return client.query("UPDATE stock SET units = units + 1 RETURNING units");
}

function genericRequest() {
  const dispatch = vi.fn((plan: UnifiedFusePlanSpec) =>
    Promise.resolve({
      ok: true,
      failedGuards: [],
      stepRows: Object.fromEntries(plan.steps.map((step) => [step.id, []])),
    }),
  );
  const mutate = vi.fn(() =>
    Promise.resolve({ ok: true, failedGuards: [], stepRows: {} }),
  );
  const coordinator = new SingleTripCoordinator(
    {
      dialectName: "custom",
      capabilities: {
        supportsReadFusion: true,
        supportsAtomicMutationPlan: true,
        supportsReturning: true,
        supportsUnifiedFusePlan: true,
      },
      executeReadBatch: () => Promise.resolve([]),
      executeMutationPlan: mutate,
      executeUnifiedPlan: dispatch,
    },
    { batchIndependentWrites: true },
  );
  return { client: new SingleTripPgClient(coordinator), coordinator, dispatch, mutate };
}

it("requires a connector validator for automatic groups", async () => {
  const { client, coordinator, mutate } = genericRequest();
  const writes = [client.query(insert, ["one"]), client.query(insert, ["two"])];
  await Promise.all(
    writes.map((item) => expect(item).rejects.toBeInstanceOf(UnsupportedCapabilityError)),
  );
  expect(coordinator.metrics().roundTripsUsed).toBe(0);
  expect(mutate).not.toHaveBeenCalled();
});

it("leaves a compiled write under the fuse interceptor even when runtime batching is enabled", async () => {
  const { client, coordinator, dispatch, mutate } = genericRequest();
  await compiledWrite(client);
  expect(mutate).not.toHaveBeenCalled();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(coordinator.metrics().roundTripsUsed).toBe(1);
});

it("never captures unrelated direct calls in a concurrent compiled write", async () => {
  const { client, dispatch, mutate } = genericRequest();
  const failure = new Error("Write failed");
  dispatch.mockRejectedValueOnce(failure);
  const compiled = compiledWrite(client);
  const unrelated = client.query("UPDATE stock SET units = 5 WHERE id = 1");
  const read = client.query("SELECT units FROM stock");
  await Promise.all([
    expect(unrelated).rejects.toBeInstanceOf(UnfusableBarrierError),
    expect(read).rejects.toBeInstanceOf(UnfusableBarrierError),
    expect(compiled).rejects.toBe(failure),
  ]);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0]?.[0].steps).toHaveLength(1);
  expect(mutate).not.toHaveBeenCalled();
});

it("retains a guard replaced while a fused operation is in flight", async () => {
  const { client, coordinator, dispatch } = genericRequest();
  coordinator.addContextGuard("member", pgSql`SELECT 1`);
  dispatch.mockImplementationOnce((plan) => {
    coordinator.addContextGuard("member", pgSql`SELECT 1 WHERE FALSE`);
    return Promise.resolve({
      ok: true,
      failedGuards: [],
      stepRows: Object.fromEntries(plan.steps.map((step) => [step.id, []])),
    });
  });
  await compiledWrite(client);
  expect(coordinator.hasUnverifiedContextGuards).toBe(true);
  await expect(client.query(insert, ["protected"])).rejects.toThrow(
    /guarded direct writes/u,
  );
  expect(coordinator.metrics().roundTripsUsed).toBe(1);
});
