import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateUuidV7 } from "singletrip";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

async function reserve(
  session: PgSingleTripSession,
  actorId: string,
  itemId: string,
  approve: (actor: string, org: string) => Promise<boolean>,
  receipt: (actor: string, item: string, available: number) => Promise<void>,
) {
  "use singletrip: maxStages=2";
  const {
    rows: [member],
  } = await session.db.query<{ org_id: string; can_buy: boolean }>(
    "SELECT org_id, can_buy FROM members WHERE id = $1",
    [actorId],
  );
  if (!member?.can_buy) {
    return null;
  }
  /* @singletrip-barrier */
  const approved = await approve(actorId, member.org_id);
  if (!approved) {
    return null;
  }
  const {
    rows: [change],
  } = await session.db.query<{ available: number }>(
    "UPDATE inventory SET available = available - 1 WHERE id = $1 AND org_id = $2 AND available > 0 AND EXISTS (SELECT 1 FROM members WHERE id = $3 AND org_id = $2 AND can_buy) RETURNING available",
    [itemId, member.org_id, actorId],
  );
  if (!change) {
    return null;
  }
  /* @singletrip-barrier */
  await receipt(actorId, itemId, change.available);
  return change;
}

async function restock(session: PgSingleTripSession, id: string) {
  "use singletrip";
  const {
    rows: [changed],
  } = await session.db.query<{ available: number }>(
    "UPDATE inventory SET available = available + 1 WHERE id = $1 RETURNING available",
    [id],
  );
  if (!changed) {
    throw new Error("Missing item");
  }
  return changed.available;
}

async function reserveAndRecord(session: PgSingleTripSession, id: string) {
  "use singletrip: maxStages=2";
  const updated = await session.db.query(
    "UPDATE inventory SET available = available - 1 WHERE id = $1 AND available > 0 RETURNING id",
    [id],
  );
  if (!updated.rows[0]) {
    return false;
  }
  await session.db.query("INSERT INTO reservations (item_id) VALUES ($1)", [id]);
  return true;
}

async function guardedHelper(session: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  if (!allowed) {
    return null;
  }
  const updated = await session.db.query("UPDATE inventory SET available = 100");
  return updated;
}

async function selectedHelper(session: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  if (!allowed) {
    return null;
  }
  return session.db.query("UPDATE inventory SET available = 100");
}

async function nestedGuard(session: PgSingleTripSession, apply: typeof guardedHelper) {
  "use singletrip";
  await session.db.query("UPDATE inventory SET available = 0");
  return /* @singletrip-replayable write */ apply(session, false);
}

const actor = generateUuidV7();
const org = generateUuidV7();
const item = generateUuidV7();

describe("Guards on mutation results", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE members (id uuid PRIMARY KEY, org_id uuid, can_buy boolean);
    CREATE TABLE inventory (id uuid PRIMARY KEY, org_id uuid, available integer);
    CREATE TABLE reservations (item_id uuid);
  `);

  beforeEach(async () => {
    await requirePool().query("TRUNCATE members, inventory, reservations");
    await requirePool().query("INSERT INTO members VALUES ($1, $2, true)", [actor, org]);
    await requirePool().query("INSERT INTO inventory VALUES ($1, $2, 1)", [item, org]);
  });

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const verify = async (trips: number, stock: number) => {
      expect(client.queries).toHaveLength(trips);
      expect(session.metrics().roundTripsUsed).toBe(trips);
      const current = await requirePool().query("SELECT available FROM inventory");
      expect(current.rows).toEqual([{ available: stock }]);
    };
    return { session, verify };
  }

  it.each(["approved", "unauthorized", "fraud", "revoked", "sold out"])(
    "sends one receipt only for a successful update (%s)",
    async (scenario) => {
      const db = requirePool();
      if (scenario === "unauthorized") {
        await db.query("UPDATE members SET can_buy = false");
      }
      if (scenario === "sold out") {
        await db.query("UPDATE inventory SET available = 0");
      }
      const approve = vi.fn(async () => {
        if (scenario === "revoked") {
          await db.query("UPDATE members SET can_buy = false");
        }
        return scenario !== "fraud";
      });
      const receipt = vi.fn(() => Promise.resolve());
      const { session, verify } = request();
      const changed = await reserve(session, actor, item, approve, receipt);
      const success = scenario === "approved";
      const permitted = scenario !== "unauthorized";
      expect(changed).toEqual(success ? { available: 0 } : null);
      expect(approve).toHaveBeenCalledTimes(Number(permitted));
      if (permitted) {
        expect(approve).toHaveBeenCalledWith(actor, org);
      }
      expect(receipt).toHaveBeenCalledTimes(Number(success));
      if (success) {
        expect(receipt).toHaveBeenCalledWith(actor, item, 0);
      }
      await verify(permitted ? 2 : 1, success || scenario === "sold out" ? 0 : 1);
    },
  );

  it("checks RETURNING before throwing without another dispatch", async () => {
    const found = request();
    expect(await restock(found.session, item)).toBe(2);
    await found.verify(1, 2);
    const missing = request();
    await expect(restock(missing.session, generateUuidV7())).rejects.toThrow(
      "Missing item",
    );
    await missing.verify(1, 2);
  });

  it("only starts the second write stage after a successful first update", async () => {
    const first = request();
    expect(await reserveAndRecord(first.session, item)).toBe(true);
    await first.verify(2, 0);
    const second = request();
    expect(await reserveAndRecord(second.session, item)).toBe(false);
    await second.verify(1, 0);
    const reservations = await requirePool().query("SELECT item_id FROM reservations");
    expect(reservations.rows).toEqual([{ item_id: item }]);
  });

  it("rejects a late SQL guard in a nested plan before dispatch", async () => {
    const { session, verify } = request();
    await expect(nestedGuard(session, guardedHelper)).rejects.toThrow(
      /before the first write/u,
    );
    await verify(0, 1);
  });

  it("rejects an input-selected plan nested after a write before dispatch", async () => {
    const { session, verify } = request();
    await expect(nestedGuard(session, selectedHelper)).rejects.toThrow(/outermost/u);
    await verify(0, 1);
  });
});
