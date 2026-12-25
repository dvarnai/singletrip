import { describe, expect, it, vi } from "vitest";
import {
  GuardRejectedError,
  InteractiveTransactionForbiddenError,
  RoundTripBudgetExceededError,
  UnfusableBarrierError,
  UnsupportedCapabilityError,
  UntransformedFuseError,
} from "singletrip";
import { transformSingleTripFused } from "singletrip/compiler";
import { createPgSession, pgSql } from "singletrip/pg";
import type { PgDriverClient } from "singletrip/pg";
import { explainQueryError } from "../../src/core/query-diagnostics.ts";

const secret = "sentinel_private_data";

function request() {
  const query = vi.fn<PgDriverClient["query"]>(() => Promise.resolve({ rows: [] }));
  const session = createPgSession({
    client: { query },
    sessionOptions: { batchIndependentWrites: true },
  });
  return { session, query, db: session.db };
}

async function rejected(action: Promise<unknown>) {
  try {
    await action;
  } catch (error: unknown) {
    return error;
  }
  throw new Error("Expected operation to fail");
}

function check(error: unknown, code: string, hint: string) {
  const detail = explainQueryError(error);
  expect(detail.code).toBe(code);
  expect(detail.reason).toBeTruthy();
  expect(detail.hint).toContain(hint);
  expect(JSON.stringify(detail)).not.toContain(secret);
  return detail;
}

describe("Safe plan diagnostics at the scheduling boundary", () => {
  it("explains the scope of a refused sequential trip without charging another", async () => {
    const { session, db, query } = request();
    await db.query("SELECT 1");
    const error = await rejected(db.query(`SELECT * FROM ${secret}`));
    const detail = check(error, "budget_exceeded", "Promise.all");
    expect(detail.reason).toContain("automatic extra trip");
    expect(detail.hint).toContain("session.withAdditionalBudget");
    expect(error).toBeInstanceOf(RoundTripBudgetExceededError);
    expect(error).toMatchObject({ hint: detail.hint, roundTripsUsed: 1 });
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("distinguishes snapshot opt-in from overlapping writes and oversize batches", async () => {
    const { db, query } = request();
    const write = () => db.query("DELETE FROM items WHERE id=$1", [secret]);
    check(
      await rejected(Promise.all([write(), db.query("SELECT 1")])),
      "mixed_read_write",
      "allowPreWriteSnapshotReads",
    );
    const overlap = await rejected(Promise.all([write(), write()]));
    const detail = check(overlap, "overlapping_writes", "session.mutate");
    expect(overlap).toBeInstanceOf(UnsupportedCapabilityError);
    expect(overlap).toMatchObject({ hint: detail.hint });
    expect((overlap as Error).message).toContain(detail.hint);
    check(
      await rejected(Promise.all(Array.from({ length: 101 }, write))),
      "batch_too_large",
      "100",
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("never recommends snapshot opt-in for a write in an explicit read callback", async () => {
    const { session, db } = request();
    const error = await rejected(
      session.readWithGuards({ allowed: pgSql`SELECT 1` }, () =>
        db.query("DELETE FROM items WHERE id=$1", [secret]),
      ),
    );
    const detail = check(error, "guarded_callback_write", "session.mutate");
    expect(detail.hint).not.toContain("allowPreWriteSnapshotReads");
  });

  it("explains why a replacement guard invalidated a pending read", async () => {
    const { session, db, query } = request();
    session.addContextGuard(secret, pgSql`SELECT 1`);
    const pending = db.query("SELECT 1");
    session.addContextGuard(secret, pgSql`SELECT 2`);
    check(await rejected(pending), "guards_changed", "stable");
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["SELECT * FROM items FOR UPDATE", "unsupported_guard_query", "non-locking SELECT"],
    ["SELECT * FROM items /* annotation */", "unsupported_query", "Remove comments"],
    ["DELETE FROM items", "unsupported_query", "WHERE"],
    [
      "INSERT INTO items (n) VALUES (DEFAULT), (1)",
      "unsupported_query",
      "DEFAULT consistently",
    ],
    ["SELECT $2", "invalid_parameters", "placeholder"],
    ["BEGIN", "interactive_transaction", "session.mutate"],
  ])("diagnoses %s before dispatch", async (sql, code, hint) => {
    const { session, db, query } = request();
    session.addContextGuard(secret, pgSql`SELECT 1`);
    const error = await rejected(db.query(sql, sql.includes("$2") ? [secret] : []));
    const detail = check(error, code, hint);
    expect(error).toMatchObject({ hint: detail.hint });
    expect(query).not.toHaveBeenCalled();
  });

  it("keeps the driver rejection intact and copies only a safe explanation into the plan", async () => {
    const { session, db, query } = request();
    const error = Object.assign(new Error("driver detail: " + secret), {
      params: [secret],
    });
    query.mockRejectedValueOnce(error);
    await expect(db.query("SELECT $1", [secret])).rejects.toBe(error);
    const detail = check(error, "query_failed", "before retrying");
    const plan = session.inspectPlan();
    expect(plan.attempts[0]?.diagnostic).toEqual(detail);
    expect(JSON.stringify(plan)).not.toContain(secret);
  });
});

describe("Typed error guidance", () => {
  it("preserves guard status, public code and labels independently of the plan code", () => {
    const error = new GuardRejectedError([`permission:${secret}`]);
    const detail = check(error, "guard_rejected", "permissions");
    expect(error.code).toBe("forbidden");
    expect(error.status).toBe(403);
    expect(error.failedGuards).toEqual([`permission:${secret}`]);
    expect(error.hint).toBe(detail.hint);
    expect(Object.keys(error)).not.toContain("hint");
  });

  it("retains compiler source locations only on the original error", () => {
    const code = [
      'import type { PgSingleTripSession } from "singletrip/pg";',
      "let count = 0;",
      "async function run(session: PgSingleTripSession) {",
      '  "use singletrip";',
      "  count++;",
      "  await session.db.query('SELECT 1');",
      "}",
    ].join("\n");
    try {
      transformSingleTripFused(code, { fileName: `${secret}.ts` });
    } catch (error: unknown) {
      const detail = check(error, "fusion_rejected", "@barrier");
      expect(detail.hint).toContain("stage-local");
      expect(error).toBeInstanceOf(UnfusableBarrierError);
      expect(error).toMatchObject({ location: `${secret}.ts:5`, hint: detail.hint });
      return;
    }
    throw new Error("Expected compiler to reject an external mutation");
  });

  it("distinguishes capture, replay, missing transformation and connector support", () => {
    const capture = new UnfusableBarrierError(
      secret,
      "A helper captured a read after mutation. " + secret,
    );
    expect(capture.hint).toBe(check(capture, "capture_failed", "RETURNING").hint);
    const replay = new Error(
      "Fused replay executed more database operations than were captured in the plan.",
    );
    check(replay, "replay_mismatch", "stable");
    const missing = new UntransformedFuseError(secret);
    expect(missing.hint).toBe(
      check(missing, "untransformed_fusion", "--import singletrip/register").hint,
    );
    const connector = new UnsupportedCapabilityError(secret, secret);
    expect(connector.hint).toBe(
      check(connector, "unsupported_connector", "compatible connector").hint,
    );
    const transaction = new InteractiveTransactionForbiddenError();
    expect(transaction.hint).toBe(
      check(transaction, "interactive_transaction", "session.mutate").hint,
    );
  });

  it("describes unsafe helpers without copying their names", () => {
    const reason = `Call to "${secret}" may run twice during capture and replay.`;
    const error = new UnfusableBarrierError(secret, reason);
    check(error, "fusion_rejected", "@replayable");
  });
});

describe("Unknown errors", () => {
  it("never reflects driver details, labels, SQL or values and never shares mutable diagnostics", () => {
    const error = Object.assign(new Error("SELECT " + secret), {
      name: "GuardRejectedError",
      code: secret,
      hint: secret,
      params: [secret],
      cause: new Error(secret),
    });
    const first = check(error, "query_failed", "before retrying");
    first.hint = secret;
    check(error, "query_failed", "before retrying");
    check(new Error("Context guards changed " + secret), "guards_changed", "stable");
    check(new UnfusableBarrierError(secret, secret), "fusion_rejected", "@barrier");
    check(secret, "query_failed", "debugger");
    check(null, "query_failed", "debugger");
  });

  it("handles throwing proxies and does not invoke application getters", () => {
    const get = vi.fn(() => {
      throw new Error(secret);
    });
    const error = Object.defineProperty(new Error(), "message", { get });
    check(error, "query_failed", "debugger");
    const { proxy, revoke } = Proxy.revocable(new Error(), {});
    revoke();
    check(proxy, "query_failed", "debugger");
    expect(get).not.toHaveBeenCalled();
  });
});
