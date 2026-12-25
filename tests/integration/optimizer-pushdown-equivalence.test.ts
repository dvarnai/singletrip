import { generateUuidV7 } from "singletrip";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeAll, describe, expect, it } from "vitest";
import { compareOptimizerPass } from "../fixtures/compare-optimizer-pass.ts";
import { usePostgres } from "../fixtures/postgres.ts";

const first = generateUuidV7();
const second = generateUuidV7();
const parent = "SELECT id FROM catalog WHERE tenant=$1 AND id=$2";
const related = "SELECT related_id AS id FROM catalog WHERE tenant=$1 AND id=$2";
const local = "SELECT sku FROM local_catalog WHERE tenant=$1 AND sku=$2";
const stock = "SELECT id FROM inventory WHERE item_id=$1";
const archived = "SELECT id FROM archives WHERE item_id=$1";
const bySku = "SELECT tenant FROM local_inventory WHERE sku=$1";
const mark = "UPDATE inventory SET seen_id=$1 WHERE id=$2 RETURNING id,seen_id";
const { requirePool } = usePostgres(`
  CREATE TABLE catalog (
    id uuid PRIMARY KEY, tenant text NOT NULL, related_id uuid NOT NULL,
    UNIQUE (tenant, id)
  );
  CREATE TABLE inventory (
    id uuid PRIMARY KEY, tenant text NOT NULL, item_id uuid NOT NULL, seen_id uuid,
    FOREIGN KEY (tenant, item_id) REFERENCES catalog(tenant, id)
  );
  CREATE TABLE archives (
    id uuid PRIMARY KEY, tenant text, item_id uuid NOT NULL,
    FOREIGN KEY (tenant, item_id) REFERENCES catalog(tenant, id)
  );
  CREATE TABLE local_catalog (
    tenant text NOT NULL, sku text NOT NULL, PRIMARY KEY (tenant,sku)
  );
  CREATE TABLE local_inventory (
    tenant text NOT NULL, sku text NOT NULL, PRIMARY KEY (tenant,sku),
    FOREIGN KEY (tenant,sku) REFERENCES local_catalog(tenant,sku)
  );
  INSERT INTO local_catalog VALUES ('east','sale'), ('west','sale');
  INSERT INTO local_inventory SELECT * FROM local_catalog;
`);

beforeAll(async () => {
  const pool = requirePool();
  await pool.query("INSERT INTO catalog VALUES ($1,'east',$2),($2,'west',$1)", [
    first,
    second,
  ]);
  await pool.query(
    "INSERT INTO inventory (id,tenant,item_id) SELECT id,tenant,id FROM catalog",
  );
  await pool.query("INSERT INTO archives VALUES ($1,NULL,$1)", [first]);
});

async function loadStock(session: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [item],
  } = await session.db.query<{ id: string }>(parent, ["east", first]);
  if (!item) {
    return [];
  }
  return (await session.db.query(stock, [item.id])).rows;
}

async function loadRelated(session: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [item],
  } = await session.db.query<{ id: string }>(related, ["east", first]);
  if (!item) {
    return [];
  }
  return (await session.db.query(stock, [item.id])).rows;
}

async function loadArchive(session: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [item],
  } = await session.db.query<{ id: string }>(parent, ["east", first]);
  if (!item) {
    return [];
  }
  return (await session.db.query(archived, [item.id])).rows;
}

async function loadLocal(session: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [item],
  } = await session.db.query<{ sku: string }>(local, ["east", "sale"]);
  if (!item) {
    return [];
  }
  return (await session.db.query(bySku, [item.sku])).rows;
}

async function markOther(session: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [item],
  } = await session.db.query<{ id: string }>(parent, ["east", first]);
  if (!item) {
    return [];
  }
  return (await session.db.query(mark, [item.id, second])).rows;
}

// The return order of a SELECT without ORDER BY is immaterial.
function records(rows: readonly unknown[]) {
  return rows.map((row) => JSON.stringify(row)).sort();
}

describe("Composite-key propagation equivalence on PostgreSQL 16", () => {
  it.each([
    {
      name: "a unique, mandatory foreign key",
      source: parent,
      target: stock,
      run: loadStock,
      push: true,
      count: 1,
    },
    {
      name: "a renamed unrelated source column",
      source: related,
      target: stock,
      run: loadRelated,
      push: false,
      count: 1,
    },
    {
      name: "a nullable MATCH SIMPLE reference",
      source: parent,
      target: archived,
      run: loadArchive,
      push: false,
      count: 1,
    },
    {
      name: "a SKU unique only inside one tenant",
      source: local,
      target: bySku,
      run: loadLocal,
      push: false,
      count: 2,
    },
    {
      name: "a binding used only in SET",
      source: parent,
      target: mark,
      run: markOther,
      push: false,
      count: 1,
    },
  ])("matches sequential pg for $name", async ({ source, target, run, push, count }) => {
    const pool = requirePool();
    const comparison = await compareOptimizerPass(pool, {
      pass: "propagateCompositeKeyPredicates",
      ordinaryCalls: 2,
      reset: async () => {
        await pool.query("UPDATE inventory SET seen_id=NULL");
      },
      snapshot: async () =>
        (
          await pool.query<{ id: string; seen_id: string | null }>(
            "SELECT id,seen_id FROM inventory ORDER BY id",
          )
        ).rows,
      ordinary: async (client) => {
        const key = source === local ? "sale" : first;
        const {
          rows: [item],
        } = await client.query({ text: source, values: ["east", key], rowMode: "array" });
        if (!Array.isArray(item) || typeof item[0] !== "string") {
          throw new Error("Missing parent row");
        }
        const values = target === mark ? [item[0], second] : [item[0]];
        const result = await client.query({ text: target, values });
        expect(result.rows).toHaveLength(count);
        return records(result.rows);
      },
      batched: async (session) => records(await run(session)),
    });
    const predicate = /"(?:inventory|archives|local_inventory)"\."tenant"\s*=\s*\$/u;
    expect(comparison.disabled.sql).not.toMatch(predicate);
    expect(predicate.test(comparison.enabled.sql)).toBe(push);
  });
});
