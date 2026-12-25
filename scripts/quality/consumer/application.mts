import assert from "node:assert/strict";
import {
  CoalescingRepository,
  generateUuidV7,
  GuardRejectedError,
  InteractiveTransactionForbiddenError,
  RoundTripBudgetExceededError,
  unwrapGuardedOutcome,
} from "singletrip";
import type { ExecutionAttempt, ManagedSession, SessionMetrics } from "singletrip";
import { openHyperdriveSession, withHyperdriveSession } from "singletrip/cloudflare";
import {
  createPgSession,
  openPgPoolSession,
  PgRawStepFactory,
  pgSql,
  SingleTripPgClient,
  withPgPoolSession,
} from "singletrip/pg";
import type { PgDriverClient, PgQueryResult, PgSingleTripSession } from "singletrip/pg";
import { renameOrganization } from "./automaticGuard.mjs";
import { loadWorkspace } from "./guardedReads.mjs";
import { recordEvents } from "./independentWrites.mjs";
import { inspectProjects } from "./inspector.mjs";
import { summary } from "./quickstart.mjs";
import { adjustStock } from "./snapshot.mjs";

// Keep the README example callable with the documented argument and return shape.
const loadSummary: (orgId: string) => Promise<{
  org: { name: string } | undefined;
  total: string | undefined;
  trips: number;
}> = summary;
assert.equal(typeof loadSummary, "function");

let observedQueries = 0;
const inspected = createPgSession({
  client: {
    query() {
      observedQueries++;
      return Promise.resolve({ rows: [] });
    },
  },
});
const observed: ExecutionAttempt[] = [];
await inspectProjects(inspected, generateUuidV7(), (plan) =>
  observed.push(...plan.attempts),
);
assert.equal(observedQueries, 1);
assert.deepEqual(observed[0]?.optimizations, [
  { kind: "deduplication", operations: [0, 1] },
]);
assert.equal(observed[0]?.operations[0]?.label, "select:projects");

let writeCalls = 0;
const recorded = await recordEvents(
  {
    query({ text, values }) {
      writeCalls++;
      assert.match(text, /^WITH /u);
      assert.equal(values?.length, 4);
      assert.notEqual(values?.[0], values?.[2]);
      assert.deepEqual([values?.[1], values?.[3]], ["first", "second"]);
      return Promise.resolve({ rows: [[true, [], "1", "1"]] });
    },
  },
  "first",
  "second",
);
assert.deepEqual(recorded, { counts: [1, 1], trips: 1 });
assert.equal(writeCalls, 1);

const id: string = generateUuidV7();
const userId = generateUuidV7();
const protectedSession = createPgSession({
  client: {
    query({ text, values }) {
      assert.match(text, /^WITH /u);
      assert.deepEqual(values, [userId, id, "New name", id]);
      return Promise.resolve({ rows: [[false, [false], null]] });
    },
  },
});
await assert.rejects(
  renameOrganization(protectedSession, userId, id, "New name"),
  GuardRejectedError,
);
assert.equal(protectedSession.metrics().roundTripsUsed, 1);
const workspace = createPgSession({
  client: {
    query({ text, values }) {
      assert.match(text, /^WITH /u);
      assert.deepEqual(values, [userId, id, id, id]);
      return Promise.resolve({ rows: [[false, [false], null, null]] });
    },
  },
});
await assert.rejects(loadWorkspace(workspace, userId, id), GuardRejectedError);
assert.equal(workspace.metrics().roundTripsUsed, 1);
assert.equal(workspace.inspectPlan().attempts[0]?.diagnostic?.code, "guard_rejected");
assert.deepEqual(workspace.metrics().history[0]?.labels, [
  "guard:auth:workspace_access",
  "select:organizations",
  "select:deals",
]);

let snapshotCalls = 0;
const adjusted = await adjustStock(
  {
    query({ text, values }) {
      snapshotCalls++;
      assert.match(text, /^WITH /u);
      assert.deepEqual(values, [4, id, id]);
      const fields = { names: ["units"], types: "0000000100000017ffffffff" };
      return Promise.resolve({
        rows: [
          [true, [], { ...fields, rows: ["(4)"] }, JSON.stringify(fields) + "\n(7)"],
        ],
      });
    },
  },
  id,
  4,
);
assert.deepEqual(adjusted, { before: 7, after: 4 });
assert.equal(snapshotCalls, 1);
assert.equal(id[14], "7");
let dispatches = 0;
const client: PgDriverClient = {
  query({ values }) {
    dispatches++;
    assert.deepEqual(values, [id]);
    return Promise.resolve({ rows: [{ id }] });
  },
};
const session: PgSingleTripSession = createPgSession({ client });
assert.ok(session.db instanceof SingleTripPgClient);
assert.ok(session.step instanceof PgRawStepFactory);
const lease = await session.db.asPgPool().connect();
await assert.rejects(lease.query("BEGIN"), InteractiveTransactionForbiddenError);
lease.release();
assert.equal(dispatches, 0);

const read = (): Promise<PgQueryResult<{ id: string }>> =>
  session.db.query({ text: "SELECT id FROM projects WHERE id = $1", values: [id] });
const [a, b] = await Promise.all([read(), read()]);
assert.deepEqual(a.rows, [{ id }]);
assert.deepEqual(b.rows, a.rows);
await assert.rejects(read(), RoundTripBudgetExceededError);
assert.equal(dispatches, 1);
const metrics: SessionMetrics = session.metrics();
assert.equal(metrics.maxRoundTrips, 1);
assert.equal(metrics.roundTripsUsed, 1);
assert.equal(metrics.logicalStatements, 2);
assert.equal(metrics.statementsExecuted, 1);
assert.equal(metrics.deduplicatedStatements, 1);
const extra = await session.withAdditionalBudget(1, "report", read);
assert.equal(extra.rows[0]?.id, id);
assert.equal(session.metrics().history[1]?.allowanceReason, "report");

const auth = createPgSession({ client });
auth.addContextGuard("auth:session", pgSql`SELECT 1 FROM sessions WHERE id = ${id}`);
assert.equal(auth.metrics().roundTripsUsed, 0);
const viewer: string = auth.unwrap(
  await auth.verifyContextGuards({
    load: () => Promise.resolve(id),
    followUpBudget: { additionalTrips: 1, reason: "persist" },
  }),
);
assert.equal(viewer, id);
assert.equal(auth.metrics().maxRoundTrips, 2);
const denied = createPgSession({ client: { query: async () => ({ rows: [] }) } });
const blocked = await denied.readWithGuards({ access: pgSql`SELECT 1 WHERE false` }, () =>
  Promise.resolve(id),
);
assert.deepEqual(blocked, { ok: false, failedGuards: ["access"] });
assert.throws(() => unwrapGuardedOutcome(blocked), GuardRejectedError);

class Projects extends CoalescingRepository<{ id: string }, string> {
  public loads = 0;
  protected override loadByIds(keys: readonly string[]) {
    this.loads++;
    return Promise.resolve(
      new Map(keys.filter((key) => key === id).map((key) => [key, { id: key }])),
    );
  }
}
const repo = new Projects(session, "projects");
const [one, many] = await Promise.all([
  repo.findById(id),
  repo.findByIds(["missing", id]),
]);
assert.deepEqual(one, { id });
assert.deepEqual(many, [{ id }]);
assert.equal(repo.loads, 1);
assert.equal(session.metrics().coalescedLookups, 2);

// Opening and closing an unused pool should need no running PostgreSQL server.
const connectionString = "postgresql://localhost/unused";
const binding = { connectionString };
const managed: ManagedSession<PgSingleTripSession>[] = [
  openPgPoolSession({ connectionString, poolMax: 1 }),
  openHyperdriveSession({ binding }),
];
for (const opened of managed) {
  assert.equal(opened.session.metrics().roundTripsUsed, 0);
  assert.ok(opened.close);
  await opened.close();
}
const action = (s: PgSingleTripSession) => Promise.resolve(s.metrics().maxRoundTrips);
const normal: number = await withPgPoolSession({ connectionString, action });
const edge: number = await withHyperdriveSession({ binding, action });
assert.equal(normal, 1);
assert.equal(edge, 1);
