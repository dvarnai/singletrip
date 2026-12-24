import { describe, expect, it } from "vitest";
import { createPgSession, pgAncestors, pgRelatedRows } from "singletrip/pg";
import type { PgSingleTripSession, PgRowSource } from "singletrip/pg";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const parent = {
  schema: "Store",
  table: "Group",
  key: "id",
  columns: ["id", "name"],
  orderBy: [{ column: "rank" }],
} satisfies PgRowSource;
const child = {
  ...parent,
  parentKey: "owner",
  columns: ["id", "name", "amount", "instant"],
  orderBy: [{ column: "rank", direction: "desc" }],
} as const;
const tree = {
  schema: parent.schema,
  table: parent.table,
  key: "id",
  parentKey: "owner",
  columns: ["id", "name"],
};
const roots = { column: "root", value: true };

function id(n: number) {
  return "01987f01-0811-7000-8000-" + String(n).padStart(12, "0");
}

async function overview(
  session: PgSingleTripSession,
  keys: readonly string[],
  start: string,
) {
  "use singletrip";
  const children = await session.db.query(
    pgRelatedRows({ parent, child, parentKeys: keys, limitPerParent: 1 }),
  );
  const chain = await session.db.query(
    pgAncestors({ ...tree, start, maxDepth: 8, maxRows: 9 }),
  );
  return { children: children.rows, chain: chain.rows };
}

describe("Related rows through the PostgreSQL session", () => {
  const { requirePool } = usePostgres(`
    CREATE SCHEMA "Store";
    CREATE TABLE "Store"."Group" (
      id uuid PRIMARY KEY, owner uuid, name text, root boolean, rank integer,
      amount numeric(28,4) DEFAULT 1234567890123456789.1200,
      instant timestamptz DEFAULT '2025-01-02 03:04:05+00'
    );
    INSERT INTO "Store"."Group" (id,owner,name,root,rank) VALUES
      ('${id(1)}',NULL,'A',true,2),
      ('${id(2)}',NULL,'B',true,1),
      ('${id(3)}',NULL,'C',true,1),
      ('${id(5)}','${id(1)}','A2',false,2),
      ('${id(4)}','${id(1)}','A1',false,2),
      ('${id(6)}','${id(1)}','A3',false,1),
      ('${id(7)}','${id(2)}','B1',false,1),
      ('${id(8)}','${id(2)}','B2',false,2),
      ('${id(9)}','${id(4)}','A1a',false,1),
      ('${id(10)}','${id(11)}','X',false,1),
      ('${id(11)}','${id(10)}','Y',false,1),
      ('${id(12)}','${id(12)}','Z',false,1);
    CREATE TABLE external_tree (id bigint PRIMARY KEY, owner bigint, name text);
    INSERT INTO external_tree VALUES
      (9223372036854775806,NULL,'parent'),
      (9223372036854775807,9223372036854775806,'child');
    CREATE TABLE codes (id varchar(6) PRIMARY KEY, owner varchar(6));
    INSERT INTO codes VALUES ('top',NULL),('child','top');
  `);

  function request() {
    const recorder = new RecordingPgClient(requirePool());
    const session = createPgSession({ client: recorder });
    const sql = () => {
      expect(recorder.queries).toHaveLength(1);
      expect(session.metrics().roundTripsUsed).toBe(1);
      return recorder.queries[0]?.text;
    };
    return { session, sql };
  }

  it("limits each group, preserves empty parents and keeps native driver field types", async () => {
    const { session, sql } = request();
    const { rows } = await session.db.query(
      pgRelatedRows({ parent, child, where: roots, limitPerParent: 2 }),
    );
    expect(rows.map((r) => [r.parent_name, r.child_name])).toEqual([
      ["B", "B2"],
      ["B", "B1"],
      ["C", null],
      ["A", "A1"],
      ["A", "A2"],
    ]);
    expect(rows[0]).toStrictEqual({
      parent_id: id(2),
      parent_name: "B",
      child_id: id(8),
      child_name: "B2",
      child_amount: "1234567890123456789.1200",
      child_instant: new Date("2025-01-02T03:04:05Z"),
    });
    expect(sql()).toContain("LEFT JOIN LATERAL");
  });

  it("keeps an empty key list empty", async () => {
    const { session, sql } = request();
    const { rows } = await session.db.query(
      pgRelatedRows({ parent, child, parentKeys: [], limitPerParent: 1 }),
    );
    expect(rows).toEqual([]);
    sql();
  });

  it("supports a null equality filter on a parent column", async () => {
    const { session, sql } = request();
    const { rows } = await session.db.query(
      pgRelatedRows({
        parent,
        child,
        where: { column: "owner", value: null },
        limitPerParent: 1,
      }),
    );
    expect(rows.map((row) => row.parent_name)).toEqual(["B", "C", "A"]);
    sql();
  });

  it("handles length-constrained keys throughout recursive path extension", async () => {
    const { session, sql } = request();
    const { rows } = await session.db.query(
      pgAncestors({
        table: "codes",
        key: "id",
        parentKey: "owner",
        columns: ["id"],
        start: "child",
        maxDepth: 5,
        maxRows: 6,
      }),
    );
    expect(rows).toEqual([
      { depth: 0, node_id: "child" },
      { depth: 1, node_id: "top" },
    ]);
    sql();
  });

  it("binds bigint arrays without text casts or JS number coercion", async () => {
    const { session, sql } = request();
    const source = { table: "external_tree", key: "id", columns: ["id"] };
    const { rows } = await session.db.query(
      pgRelatedRows({
        parent: source,
        child: { ...source, parentKey: "owner" },
        parentKeys: [9223372036854775806n],
        limitPerParent: 2,
      }),
    );
    expect(rows).toEqual([
      { parent_id: "9223372036854775806", child_id: "9223372036854775807" },
    ]);
    expect(sql()).toContain("ANY($1)");
  });

  it.each([
    [9, 0, 9, ["A1a"]],
    [9, 1, 9, ["A1a", "A1"]],
    [9, 8, 2, ["A1a", "A1"]],
    [9, 8, 9, ["A1a", "A1", "A"]],
    [10, 8, 9, ["X", "Y"]],
    [12, 8, 9, ["Z"]],
    [99, 8, 9, []],
  ] as const)(
    "walks %i bounded by depth %i and rows %i",
    async (key, maxDepth, maxRows, names) => {
      const { session, sql } = request();
      const { rows } = await session.db.query(
        pgAncestors({ ...tree, start: id(key), maxDepth, maxRows }),
      );
      expect(rows.map((r) => [r.depth, r.node_name])).toEqual(
        names.map((name, index) => [index, name]),
      );
      expect(sql()).toContain("WITH RECURSIVE");
    },
  );

  it("combines lateral and recursive reads in one transformed plan", async () => {
    const { session, sql } = request();
    const result = await overview(session, [id(3), id(1)], id(9));
    expect(result.children.map((r) => [r.parent_name, r.child_name])).toEqual([
      ["C", null],
      ["A", "A1"],
    ]);
    expect(result.chain.map((r) => r.node_name)).toEqual(["A1a", "A1", "A"]);
    expect(sql()).toContain("LEFT JOIN LATERAL");
    expect(sql()).toContain("WITH RECURSIVE");
  });
});
