import { describe, expect, it } from "vitest";
import {
  assertIndependentPgWrites,
  assertPgSnapshotReads,
} from "../../src/connectors/pg/pg-independent-writes.ts";
import type { MutationStepSpec } from "../../src/core/types/mutation-step-spec.ts";
import type { ReadBatchItem } from "../../src/core/types/read-batch-item.ts";

function read(sql: string, params: readonly unknown[] = []): ReadBatchItem {
  return { label: "before", payload: { sql, params }, decodeRows: (rows) => rows };
}

const update: MutationStepSpec = {
  name: "stock",
  kind: "update",
  unguardedQuery: { sql: "UPDATE stock SET n=n-1 WHERE id=$1", params: [5] },
  hasReturning: false,
  columnCastModes: [],
  buildGuardedQuery() {
    throw new Error("Snapshot validation must never evaluate a guarded builder");
  },
  decodeRows: (rows) => rows,
};

describe("Pre-write PostgreSQL snapshot reads", () => {
  it("allows qualified reads of the write target, unrelated tables and literal probes", () => {
    const reads = [
      read("SELECT 1"),
      read('SELECT 1 AS "available";'),
      read("SELECT * FROM stock"),
      read('select "stock".* from "public"."stock" limit $1', [1]),
      read("select public.stock.* from public.stock limit 0"),
      read(
        "SELECT n, stock.id AS item, public.stock.title, 1 AS flag FROM public.stock WHERE id=$1::int AND (n>0 AND tag IS NOT NULL) LIMIT 1",
        [5],
      ),
      read('select "id", "n" from "stock" where "stock"."id" = $1 limit $2', [5, 1]),
      read(
        'select "orders"."id" as "orderId" from "orders" where ("orders"."status" = $1 and "orders"."id" <> $2)',
        ["open", 7],
      ),
      read("SELECT 1 FROM jobs WHERE parent IS NULL"),
      read(
        'SELECT "current_user" AS "role", "n"";$9" FROM "row.logs" WHERE label = \'FOR UPDATE; -- $9\'',
      ),
    ];
    assertIndependentPgWrites([update]);
    assertPgSnapshotReads(reads, [update]);
  });

  it("checks each placeholder namespace independently, including parameterized LIMIT", () => {
    assertPgSnapshotReads(
      [
        read("SELECT id FROM jobs WHERE id=$2 and qty > $2 LIMIT $1", [2, 1]),
        read("SELECT * FROM jobs LIMIT $1", [3]),
      ],
      [update],
    );
  });

  it.each([
    "SELECT 2",
    "SELECT 1, 1",
    "SELECT id",
    "SELECT *",
    "SELECT 1 INTO copied",
    "SELECT id INTO copied FROM jobs",
    "SELECT id FROM jobs INTO copied",
    "SELECT DISTINCT id FROM jobs",
    "SELECT id, * FROM jobs",
    "SELECT jobs.*, id FROM jobs",
    "SELECT jobs.* AS alias FROM jobs",
    "SELECT id + 1 FROM jobs",
    "SELECT other.id FROM jobs",
    "SELECT jobs.id, other.id FROM jobs",
    "SELECT other.jobs.* FROM public.jobs",
    "SELECT app.jobs.id, public.jobs.n FROM app.jobs",
    "SELECT * FROM jobs WHERE other.id=2",
    "SELECT * FROM jobs AS other",
    "SELECT * FROM jobs other",
    "SELECT * FROM jobs JOIN stock ON stock.id=jobs.item",
    "SELECT * FROM jobs, stock",
    "SELECT * FROM jobs WHERE id=2 OR n=1",
    "SELECT * FROM jobs WHERE n=stock.n",
    "SELECT * FROM jobs WHERE id IN (SELECT id FROM jobs)",
    "SELECT 1 WHERE EXISTS (SELECT 1 FROM jobs)",
    "SELECT * FROM (SELECT * FROM jobs)",
    "SELECT (SELECT id FROM jobs)",
    "SELECT * FROM jobs UNION SELECT * FROM jobs",
    "WITH c AS (SELECT 1) SELECT * FROM c",
    "WITH c AS (DELETE FROM jobs RETURNING *) SELECT * FROM c",
    "SELECT count(*) FROM jobs",
    "SELECT max(id) FROM jobs",
    "SELECT now() FROM jobs",
    "SELECT nextval('jobs')",
    "SELECT current_timestamp FROM jobs",
    "SELECT current_user FROM jobs",
    "SELECT * FROM jobs WHERE id=random()",
    "SELECT * FROM jobs ORDER BY id",
    "SELECT * FROM jobs LIMIT -1",
    "SELECT * FROM jobs LIMIT 1.5",
    "SELECT * FROM jobs LIMIT ALL",
    "SELECT * FROM jobs LIMIT 1 OFFSET 2",
    "SELECT * FROM jobs LIMIT 1 FOR UPDATE",
    "SELECT * FROM jobs FOR NO KEY UPDATE OF jobs NOWAIT",
    "SELECT * FROM jobs FOR SHARE",
    "SELECT * FROM jobs FOR KEY SHARE SKIP LOCKED",
    "SELECT * FROM jobs /* trace */",
    "SELECT * FROM jobs; -- trailing",
    "SELECT * FROM jobs; DELETE FROM jobs WHERE id=1",
    "SELECT * FROM _ST_S0",
    'SELECT * FROM "_st_s0"',
    "SELECT _st_r0.id FROM jobs",
    "SELECT id AS _st_q0 FROM jobs",
    "UPDATE jobs SET n=0 WHERE id=1",
  ])("rejects non-snapshot SQL in %s", (sql) => {
    expect(() => {
      assertPgSnapshotReads([read("SELECT 1"), read(sql)], [update]);
    }).toThrow(/snapshot reads/u);
  });

  it.each([
    ["SELECT * FROM stock LIMIT $0", [1]],
    ["SELECT * FROM stock LIMIT $2", [1, 2]],
    ["SELECT * FROM stock LIMIT $1", new Array<number>(1)],
    ["SELECT * FROM stock LIMIT $1", []],
    ["SELECT 1", [1]],
    ["SELECT id FROM stock WHERE id=$1 LIMIT $1", [1, 2]],
    ["SELECT id FROM stock WHERE id=$1 LIMIT $3", [1, 2]],
  ] as const)("checks parameter count and density for %s (%#)", (sql, params) => {
    expect(() => {
      assertPgSnapshotReads([read(sql, params)], [update]);
    }).toThrow(/snapshot reads/u);
  });

  it("includes every read and write parameter in the 65535 limit", () => {
    const values = Array.from({ length: 65_532 }, (_, i) => "($" + String(i + 1) + ")");
    const insert: MutationStepSpec = {
      ...update,
      name: "log",
      kind: "insert",
      unguardedQuery: {
        sql: "INSERT INTO log (message) VALUES " + values.join(","),
        params: values,
      },
    };
    const writes = [insert, update];
    const rows = read("SELECT * FROM stock LIMIT $1", [1]);
    assertIndependentPgWrites(writes);
    assertPgSnapshotReads([rows, rows], writes);
    expect(() => {
      assertPgSnapshotReads([rows, rows, rows], writes);
    }).toThrow(/65535/u);
  });
});
