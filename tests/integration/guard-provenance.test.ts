import { generateUuidV7 } from "singletrip";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const increment = "UPDATE tally SET n = n + 1 RETURNING n";

async function direct(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const {
    rows: [account],
  } = await session.db.query<{ state: string }>(
    "SELECT state FROM accounts WHERE id = $1",
    [id],
  );
  if (!account) {
    return null;
  }
  if (account.state === "closed") {
    return null;
  }
  return session.db.query(increment);
}

async function alias(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const {
    rows: [account],
  } = await session.db.query<{ state: string }>(
    "SELECT state FROM accounts WHERE id = $1",
    [id],
  );
  if (!account) {
    return null;
  }
  const closed = account.state === "closed";
  if (closed) {
    return null;
  }
  return session.db.query(increment);
}

async function renamed(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const result = await session.db.query<{ state: string }>(
    "SELECT state FROM accounts WHERE id = $1",
    [id],
  );
  const {
    rows: [account],
  } = result;
  if (!account) {
    return null;
  }
  const { state: status } = account;
  const closed = status === "closed";
  if (closed) {
    return null;
  }
  return session.db.query(increment);
}

async function booleanField(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const {
    rows: [account],
  } = await session.db.query<{ allowed: boolean }>(
    "SELECT allowed FROM accounts WHERE id = $1",
    [id],
  );
  if (!account) {
    return null;
  }
  const allow = account.allowed;
  if (!allow) {
    return null;
  }
  return session.db.query(increment);
}

async function rowCount(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const result = await session.db.query("SELECT id FROM accounts WHERE id = $1", [id]);
  if (result.rowCount < 1) {
    return null;
  }
  return session.db.query(increment);
}

async function rowsLength(session: PgSingleTripSession, id: string) {
  "use singletrip: maxStages=2";
  const result = await session.db.query("SELECT id FROM accounts WHERE id = $1", [id]);
  if (result.rows.length === 0) {
    return null;
  }
  return session.db.query(increment);
}

async function aliasLength(session: PgSingleTripSession, id: string) {
  "use singletrip: maxStages=2";
  const result = await session.db.query("SELECT id FROM accounts WHERE id = $1", [id]);
  const rows = result.rows;
  if (rows.length === 0) {
    return null;
  }
  return session.db.query(increment);
}

async function destructuredLength(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const result = await session.db.query("SELECT id FROM accounts WHERE id = $1", [id]);
  const rows = result.rows;
  const { length } = rows;
  if (length === 0) {
    return null;
  }
  return session.db.query(increment);
}

async function nestedLength(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const result = await session.db.query("SELECT id FROM accounts WHERE id = $1", [id]);
  const {
    rows: { length: count },
  } = result;
  if (count < 1) {
    return null;
  }
  return session.db.query(increment);
}

function isClosed(state: string) {
  return state.toLowerCase() === "closed";
}

async function derived(session: PgSingleTripSession, id: string) {
  "use singletrip: maxStages=2";
  const result = await session.db.query<{ state: string }>(
    "SELECT state FROM accounts WHERE id = $1",
    [id],
  );
  const {
    rows: [account],
  } = result;
  if (!account) {
    return null;
  }
  const state = account.state;
  const closed = /* @singletrip-replayable */ isClosed(state);
  if (closed) {
    return null;
  }
  return session.db.query(increment);
}

async function callGuard(session: PgSingleTripSession, id: string) {
  "use singletrip: maxStages=2";
  const result = await session.db.query<{ state: string }>(
    "SELECT state FROM accounts WHERE id = $1",
    [id],
  );
  const [account] = result.rows;
  if (!account) {
    return null;
  }
  const state = account.state;
  if (/* @singletrip-replayable */ isClosed(state)) {
    return null;
  }
  return session.db.query(increment);
}

async function mutable(session: PgSingleTripSession, id: string) {
  "use singletrip: maxStages=2";
  const {
    rows: [account],
  } = await session.db.query<{ state: string }>(
    "SELECT state FROM accounts WHERE id = $1",
    [id],
  );
  if (!account) {
    return null;
  }
  let blocked = false;
  if (account.state === "closed") {
    blocked = true;
  }
  if (blocked) {
    return null;
  }
  return session.db.query(increment);
}

async function requireTwo(session: PgSingleTripSession, id: string) {
  "use singletrip: maxStages=2";
  const result = await session.db.query(
    "SELECT id FROM accounts WHERE id = $1 OR allowed",
    [id],
  );
  const {
    rows: { length },
  } = result;
  if (length < 2) {
    return null;
  }
  return session.db.query(increment);
}

const open = generateUuidV7();
const closed = generateUuidV7();
const missing = generateUuidV7();

describe("Preserving guard decisions across capture and replay", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE accounts (id uuid PRIMARY KEY, state text NOT NULL, allowed boolean NOT NULL);
    CREATE TABLE tally (n integer NOT NULL);
    INSERT INTO tally VALUES(0);
    INSERT INTO accounts VALUES ('${open}', 'open', true), ('${closed}', 'closed', false);
  `);

  beforeEach(async () => {
    await requirePool().query("UPDATE tally SET n = 0");
  });

  async function check(
    workflow: typeof direct,
    actor: string,
    accepted: boolean,
    staged = false,
  ) {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const result = await workflow(session, actor);
    const persisted = await requirePool().query("SELECT n FROM tally");
    expect(persisted.rows).toEqual([{ n: Number(accepted) }]);
    expect(result?.rows ?? null).toEqual(accepted ? [{ n: 1 }] : null);
    const trips = staged && accepted ? 2 : 1;
    expect(client.queries).toHaveLength(trips);
    expect(session.metrics().roundTripsUsed).toBe(trips);
    if (staged) {
      expect(client.executedSql[0]).not.toContain("UPDATE tally");
    } else {
      expect(client.executedSql[0]).toContain("UPDATE tally");
      expect(client.executedSql[0]).toContain('"_st_guard_summary"');
    }
  }

  for (const [label, workflow, denied] of [
    ["direct state comparison", direct, closed],
    ["aliased state comparison", alias, closed],
    ["renamed state comparison", renamed, closed],
    ["aliased boolean column", booleanField, closed],
    ["raw rowCount", rowCount, missing],
    ["result.rows.length", rowsLength, missing],
    ["rows alias", aliasLength, missing],
    ["destructured length", destructuredLength, missing],
    ["nested length alias", nestedLength, missing],
  ] as const) {
    it("blocks the write in one trip for " + label, async () => {
      await check(workflow, denied, false);
    });
    it("allows the write in one trip for " + label, async () => {
      await check(workflow, open, true);
    });
  }

  for (const [label, workflow] of [
    ["helper return value", derived],
    ["helper call in the guard", callGuard],
    ["mutable condition", mutable],
  ] as const) {
    it("waits for the " + label + " before allowing a write", async () => {
      await check(workflow, open, true, true);
    });
    it("does not dispatch a write denied by the " + label, async () => {
      await check(workflow, closed, false, true);
    });
  }

  it.each([false, true])(
    "waits for the actual number of rows (allow=%s)",
    async (allow) => {
      await check(requireTwo, allow ? closed : open, allow, true);
    },
  );
});
