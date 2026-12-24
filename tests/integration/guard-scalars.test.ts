import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const increment = "UPDATE tally SET n = n + 1 RETURNING n";

async function firstFlag(s: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  const {
    rows: [first],
  } = await s.db.query<{ allowed: boolean }>(
    "SELECT allowed FROM (VALUES (1, $1::boolean), (2, NOT $1)) AS v(pos, allowed) ORDER BY pos",
    [allowed],
  );
  if (!first?.allowed) {
    return null;
  }
  return s.db.query(increment);
}

async function firstState(s: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  const result = await s.db.query<{ state: string }>(
    "SELECT state FROM (VALUES (true,'open'), (false,'closed')) AS v(enabled,state) ORDER BY (enabled = $1) DESC",
    [allowed],
  );
  const first = result.rows[0];
  if (!first) {
    return null;
  }
  const open = first.state === "open";
  if (!open) {
    return null;
  }
  return s.db.query(increment);
}

async function firstRole(s: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  const {
    rows: [first],
  } = await s.db.query<{ role: string }>(
    "SELECT role FROM (VALUES (true,'admin'), (false,'guest')) AS v(enabled,role) ORDER BY (enabled = $1) DESC",
    [allowed],
  );
  if (!first || !["admin", "owner"].includes(first.role)) {
    return null;
  }
  return s.db.query(increment);
}

async function jsonQuota(s: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ meta: { quota: number } }>(
    "SELECT jsonb_build_object('quota', $1::int) AS meta",
    [allowed ? 1 : 10],
  );
  if (!row || row.meta.quota > 2) {
    return null;
  }
  return s.db.query(increment);
}

async function jsonType(s: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ meta: { quota: number | string } }>("SELECT $1::jsonb AS meta", [
    allowed ? '{"quota":1}' : '{"quota":"1"}',
  ]);
  if (1 !== row?.meta.quota) {
    return null;
  }
  return s.db.query(increment);
}

async function stringType(s: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ n: string | number }>("SELECT 1::integer AS n");
  if (row?.n !== "1") {
    return null;
  }
  return s.db.query(increment);
}

async function jsonString(s: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ meta: { n: string | number } }>("SELECT $1::jsonb AS meta", [
    allowed ? '{"n":"1"}' : '{"n":1}',
  ]);
  if (row?.meta.n !== "1") {
    return null;
  }
  return s.db.query(increment);
}

async function jsonBoolean(s: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ meta: { flag: string | boolean } }>("SELECT $1::jsonb AS meta", [
    allowed ? '{"flag":true}' : '{"flag":"true"}',
  ]);
  if (row?.meta.flag !== true) {
    return null;
  }
  return s.db.query(increment);
}

async function count(s: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ n: string | number }>("SELECT count(*) AS n FROM tally");
  if (row?.n !== 1) {
    return null;
  }
  return s.db.query(increment);
}

async function integerCount(s: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ n: number }>("SELECT count(*)::int AS n FROM tally");
  if (row?.n !== 1) {
    return null;
  }
  return s.db.query(increment);
}

describe("Scalar guards match the decoded first row", () => {
  const { requirePool } = usePostgres(
    "CREATE TABLE tally(n integer); INSERT INTO tally VALUES(0);",
  );
  beforeEach(async () => {
    await requirePool().query("UPDATE tally SET n=0");
  });

  async function check(run: typeof firstFlag, allowed: boolean) {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const changed = await run(session, allowed);
    const state = await requirePool().query("SELECT n FROM tally");
    expect(state.rows).toEqual([{ n: Number(allowed) }]);
    expect(changed?.rows ?? null).toEqual(allowed ? [{ n: 1 }] : null);
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  }

  for (const run of [
    firstFlag,
    firstState,
    firstRole,
    jsonQuota,
    jsonType,
    jsonString,
    jsonBoolean,
  ]) {
    it("blocks an ineligible write for " + run.name, async () => {
      await check(run, false);
    });
    it("permits an eligible write for " + run.name, async () => {
      await check(run, true);
    });
  }
  it("does not coerce a string to match an integer column", async () => {
    await check(stringType, false);
  });
  it("does not equate the driver's bigint string with a JS number", async () => {
    await check(count, false);
  });
  it("preserves numeric equality after an explicit int cast", async () => {
    await check(integerCount, true);
  });
});
