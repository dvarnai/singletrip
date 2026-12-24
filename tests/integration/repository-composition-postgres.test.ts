import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Kysely, PostgresDialect } from "kysely";
import {
  fused,
  generateUuidV7,
  RoundTripBudgetExceededError,
  UnfusableBarrierError,
} from "singletrip";
import { withDrizzle } from "singletrip/drizzle";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

class Inventory {
  private readonly session: PgSingleTripSession;

  public constructor(session: PgSingleTripSession) {
    this.session = session;
  }

  public current(id: string) {
    const text = "SELECT n FROM inventory WHERE id = $1";
    const config = { text, values: [id] };
    const lookup = config;
    return this.session.db.query<{ n: number }>(lookup);
  }

  public async enabled(id: string) {
    const { rows } = await this.session.db.query<{ enabled: boolean }>(
      "SELECT enabled FROM inventory WHERE id = $1",
      [id],
    );
    return rows[0]?.enabled;
  }

  public increment(id: string) {
    const text = "UPDATE inventory SET n = n + 1 WHERE id = $1 RETURNING n";
    return this.session.db.query<{ n: number }>({ text, values: [id] });
  }
}

class Warehouse {
  private readonly inventory: Inventory;

  public constructor(inventory: Inventory) {
    this.inventory = inventory;
  }

  public async read(id: string) {
    const [current, enabled] = await Promise.all([
      this.inventory.current(id),
      this.inventory.enabled(id),
    ]);
    return { before: current.rows[0]?.n, enabled };
  }

  public async claim(id: string) {
    const result = await this.inventory.increment(id);
    return result.rows[0];
  }

  @fused
  public async run(id: string) {
    const item = await this.read(id);
    if (!item.enabled) {
      return null;
    }
    const changed = await this.claim(id);
    return { before: item.before, changed };
  }
}

class BuilderInventory {
  private readonly db: Kysely<{ inventory: { id: string; enabled: boolean; n: number } }>;

  public constructor(
    db: Kysely<{ inventory: { id: string; enabled: boolean; n: number } }>,
  ) {
    this.db = db;
  }

  public find(id: string) {
    return this.db
      .selectFrom("inventory")
      .select(["id", "enabled"])
      .where("id", "=", id)
      .executeTakeFirst();
  }

  public set(id: string) {
    return this.db
      .updateTable("inventory")
      .set({ n: 9 })
      .where("id", "=", id)
      .returning("n")
      .executeTakeFirst();
  }

  @fused
  public async run(id: string) {
    const found = await this.find(id);
    if (!found?.enabled) {
      return null;
    }
    return await this.set(found.id);
  }
}

async function tagged(db: NodePgDatabase) {
  "use singletrip";
  const before = await db.execute<{ enabled: boolean; n: number }>(
    sql`SELECT enabled, n FROM inventory WHERE sku='main'`,
  );
  const [item] = before.rows;
  if (!item?.enabled) {
    return null;
  }
  const changed = await db.execute<{ n: number }>(
    sql`UPDATE inventory SET n = n + 1 WHERE sku='main' RETURNING n`,
  );
  return { before, changed };
}

const id = generateUuidV7();
const missing = generateUuidV7();

describe("repository composition on PostgreSQL", () => {
  const { requirePool } = usePostgres(
    "CREATE TABLE inventory(id uuid PRIMARY KEY, sku text UNIQUE, enabled boolean, n integer)",
  );

  beforeEach(async () => {
    const db = requirePool();
    await db.query("TRUNCATE inventory");
    await db.query("INSERT INTO inventory VALUES ($1, 'main', true, 4)", [id]);
  });

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const check = async (after: number) => {
      expect(client.queries).toHaveLength(1);
      expect(session.metrics().roundTripsUsed).toBe(1);
      expect(client.executedSql[0]).toContain("/* singletrip:fuse");
      const state = await requirePool().query("SELECT n FROM inventory");
      expect(state.rows).toEqual([{ n: after }]);
    };
    return { session, client, check };
  }

  it.each([id, missing])(
    "combines delegated parallel reads and a single write for %s",
    async (key) => {
      const { session, check, client } = request();
      const warehouse = new Warehouse(new Inventory(session));
      expect(await warehouse.run(key)).toEqual(
        key === id ? { before: 4, changed: { n: 5 } } : null,
      );
      expect(client.executedSql[0]).toContain("SELECT enabled FROM inventory");
      expect(client.executedSql[0]).toContain("SELECT n FROM inventory");
      await check(key === id ? 5 : 4);
    },
  );

  it.each([id, missing])(
    "passes Kysely results through builder methods for %s",
    async (key) => {
      const { session, check } = request();
      const db = new Kysely<{ inventory: { id: string; enabled: boolean; n: number } }>({
        dialect: new PostgresDialect({ pool: session.db.asPgPool() }),
      });
      try {
        const builder = new BuilderInventory(db);
        expect(await builder.run(key)).toEqual(key === id ? { n: 9 } : null);
        await check(key === id ? 9 : 4);
      } finally {
        await db.destroy();
      }
    },
  );

  it.each([true, false])(
    "preserves raw Drizzle result shape and applies the guard for enabled=%s",
    async (enabled) => {
      const { session, check } = request();
      await requirePool().query("UPDATE inventory SET enabled=$1", [enabled]);
      const { db } = withDrizzle(session);
      const result = await tagged(db);
      if (enabled) {
        expect(result?.before).toMatchObject({
          command: "SELECT",
          rowCount: 1,
          rows: [{ enabled: true, n: 4 }],
        });
        expect(result?.changed).toMatchObject({
          command: "UPDATE",
          rowCount: 1,
          rows: [{ n: 5 }],
        });
      } else {
        expect(result).toBeNull();
      }
      await expect(db.execute(sql`SELECT 1`)).rejects.toBeInstanceOf(
        RoundTripBudgetExceededError,
      );
      await check(enabled ? 5 : 4);
    },
  );

  it("checks structural Drizzle databases before invoking execute", async () => {
    const db = drizzle.mock();
    const execute = vi.spyOn(db, "execute");
    await expect(tagged(db)).rejects.toBeInstanceOf(UnfusableBarrierError);
    expect(execute).not.toHaveBeenCalled();
  });
});
