import { describe, expect, it, vi } from "vitest";
import { UnsupportedCapabilityError } from "../../src/index.ts";
import type {
  MutationPlanSpec,
  MutationStepSpec,
  ReadBatchItem,
} from "../../src/index.ts";
import {
  compilePgMutationPlan,
  PostgresConnector,
} from "../../src/connectors/pg/index.ts";
import type { PgDriverClient } from "../../src/connectors/pg/index.ts";
import { PgBatchWrite } from "../../src/connectors/pg/pg-batch-write.ts";
import { decodePgFields, pgTextTypes } from "../../src/connectors/pg/pg-text-rows.ts";
import { PgTopLevelWrite } from "../../src/connectors/pg/pg-top-level-write.ts";

function step(
  kind: MutationStepSpec["kind"],
  sql: string,
  params: readonly unknown[],
  hasReturning = false,
) {
  const marker = new PgBatchWrite();
  const spec: MutationStepSpec = {
    name: kind,
    kind,
    unguardedQuery: { sql, params },
    buildGuardedQuery() {
      throw new Error("A direct driver write cannot build guarded SQL.");
    },
    resultMode: "array",
    driverOptions: { types: pgTextTypes, singletripBatch: marker },
    columnCastModes: [],
    hasReturning,
    decodeRows: (rows) => rows,
  };
  return { marker, spec };
}

function writes() {
  const first = step(
    "insert",
    "INSERT INTO events (id, label) VALUES ($1, '$2'), ($2, '$1');",
    [1, 2],
  );
  const second = step(
    "update",
    'UPDATE stock SET amount=$1 WHERE id=$2 RETURNING id AS "x", amount AS "x";',
    [45, 10],
    true,
  );
  const third = step("delete", "DELETE FROM pending WHERE id=$1;", [8]);
  return { first, second, third, steps: [first.spec, second.spec, third.spec] };
}

function snapshot(
  sql: string,
  params: readonly unknown[] = [],
  resultMode: "object" | "array" = "object",
): ReadBatchItem {
  return {
    label: "select:stock",
    payload: { sql, params },
    resultMode,
    driverOptions: { types: pgTextTypes },
    decodeRows() {
      throw new Error("Caller-specific decoding belongs to the queue.");
    },
  };
}

function guardQuery(sql: string, params: readonly unknown[] = [], name = "allow") {
  return { name, query: { sql, params } };
}

describe("Automatic enforcement of context guards", () => {
  it("uses validated SQL for a singleton even if a descriptor ignores its guard", async () => {
    const { third } = writes();
    const buildGuardedQuery = vi.fn(() => third.spec.unguardedQuery);
    const params = [true];
    const guard = guardQuery("SELECT 1 WHERE $1::boolean", params);
    const plan = {
      guards: [guard],
      steps: [{ ...third.spec, buildGuardedQuery }],
    };
    const query = vi.fn<PgDriverClient["query"]>(() =>
      Promise.resolve({ rows: [[true, [true], "1"]] }),
    );
    const connector = new PostgresConnector({ query });
    const dispatch = connector.prepareGuardedWrites(plan);
    expect(query).not.toHaveBeenCalled();
    guard.query.sql = "SELECT 1 WHERE FALSE";
    params[0] = false;
    const result = await dispatch();
    expect(result.ok).toBe(true);
    expect(third.marker.rowCount).toBe(1);
    expect(buildGuardedQuery).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    const config = query.mock.calls[0]?.[0];
    expect(config?.values).toStrictEqual([true, 8]);
    expect(config?.text).toContain("EXISTS(SELECT 1 WHERE $1::boolean)");
    expect(config?.text).toContain(
      'DELETE FROM pending WHERE (id=$2) AND ((SELECT "all_passed" FROM "_st_guard_summary"))\nRETURNING 1',
    );
  });

  it("orders joined and nested guard queries before all writes and gates every snapshot", async () => {
    const { steps, first, third } = writes();
    const guards = [
      guardQuery(
        'SELECT "s"."id" FROM "sessions" AS "s" INNER JOIN "users" AS "u" ON "s"."uid" = "u"."id" WHERE ("s"."id" = $1 AND "s"."revoked" IS NULL AND "s"."expires" > now()) LIMIT $2;',
        [11, 1],
        "active",
      ),
      guardQuery(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM "members" m WHERE m.org=$2 AND m.id=$1 AND m.role IN ('owner', 'editor') AND m.role != '$1;UPDATE' AND m.removed_by <> $1)`,
        [23, 24],
        "member",
      ),
    ];
    const snapshotReads = [
      snapshot("SELECT label FROM events WHERE id=$1", [1]),
      snapshot("SELECT 1"),
    ];
    const fields = {
      names: ["x", "x"],
      types: "0000000200000017ffffffff00000014ffffffff",
      rows: ["(10,45)"],
    };
    const old = '{"names":["label"],"types":"0000000100000019ffffffff"}\n(ready)';
    const one = '{"names":["?column?"],"types":"0000000100000017ffffffff"}\n(1)';
    const query = vi.fn<PgDriverClient["query"]>(() =>
      Promise.resolve({ rows: [[true, [true, true], "2", fields, "0", old, one]] }),
    );
    const connector = new PostgresConnector({ query });
    const plan = { guards, steps, snapshotReads };
    const dispatch = connector.prepareGuardedWrites(plan);
    const result = await dispatch();
    expect(query).toHaveBeenCalledTimes(1);
    const config = query.mock.calls[0]?.[0];
    expect(config?.values).toStrictEqual([11, 1, 23, 24, 1, 2, 45, 10, 8, 1]);
    const sql = config?.text;
    expect(sql).toContain('CASE WHEN "_st_g0"."ok" THEN EXISTS(SELECT 1 WHERE EXISTS');
    expect(sql).toContain("m.org=$4 AND m.id=$3");
    expect(sql).toContain("m.role != '$1;UPDATE' AND m.removed_by <> $3");
    expect(sql).toContain("UPDATE stock SET amount=$7 WHERE (id=$8) AND");
    expect(sql).toContain("DELETE FROM pending WHERE (id=$9) AND");
    expect(sql).toContain("SELECT label FROM events WHERE id=$10");
    expect(
      sql?.match(
        /CASE WHEN \(SELECT "all_passed" FROM "_st_guard_summary"\) THEN \(WITH/gu,
      ),
    ).toHaveLength(2);
    expect(sql?.match(/SELECT "all_passed" FROM "_st_guard_summary"/gu)).toHaveLength(6);
    expect([first.marker.rowCount, third.marker.rowCount]).toEqual([2, 0]);
    expect(decodePgFields(result.stepRows.update ?? [], undefined)).toEqual([[10, "45"]]);
    expect(decodePgFields(result.snapshotRows?.[0] ?? [], undefined)).toEqual([
      { label: "ready" },
    ]);
    expect(decodePgFields(result.snapshotRows?.[1] ?? [], undefined)).toEqual([
      { "?column?": 1 },
    ]);
  });

  it.each([false, "f"])(
    "reports only the first failed guard before decoding any results (status %s)",
    async (status) => {
      const { steps, first, third } = writes();
      const guards = [
        guardQuery("SELECT 1", [], "active"),
        guardQuery("SELECT 1 WHERE FALSE", [], "denied"),
        guardQuery("SELECT 1", [], "skipped"),
      ];
      const query = vi.fn(() =>
        Promise.resolve({
          rows: [[status, "[true,false,false]", null, null, null, null]],
        }),
      );
      const result = await new PostgresConnector({ query }).executeMutationPlan({
        guards,
        steps,
        snapshotReads: [snapshot("SELECT 1")],
      });
      expect(result).toStrictEqual({ ok: false, failedGuards: ["denied"], stepRows: {} });
      expect(first.marker.rowCount).toBeUndefined();
      expect(third.marker.rowCount).toBeUndefined();
      expect(query).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["SELECT 1 WHERE $1 = $2", [1]],
    ["SELECT 1 WHERE $2", [true, true]],
    ["SELECT '$1'", [true]],
    ['SELECT "$1"', [true]],
    ["SELECT $1::int", new Array<number>(1)],
    ["SELECT 1 WHERE $01", [true]],
    ["SELECT 1 WHERE $0", [true]],
    ["SELECT 1 WHERE $1bad", [true]],
    ["SELECT 1; SELECT 1", []],
    ["SELECT 1 WHERE TRUE); SELECT 1", []],
    ["SELECT 1 WHERE (TRUE", []],
    ["SELECT 1) OR EXISTS(SELECT 1", []],
    ["SELECT 1 -- tail", []],
    ["SELECT 1 /* tail */", []],
    ["SELECT 1 FROM _st_g0", []],
    ['SELECT * FROM "_st_guard_summary"', []],
    ['SELECT 1 WHERE EXISTS (SELECT 1 FROM "_st_s0")', []],
    ["SELECT 1 FROM stock FOR SHARE", []],
    ["SELECT 1 INTO temp_table", []],
    ["WITH edited AS (DELETE FROM jobs RETURNING *) SELECT * FROM edited", []],
    ["DELETE FROM jobs RETURNING id", []],
    ["CALL refresh()", []],
  ] as const)("refuses an unsafe guard before dispatch, case %#", async (sql, params) => {
    const { third } = writes();
    const plan = {
      steps: [third.spec],
      guards: [guardQuery("SELECT 1"), guardQuery(sql, params, "second")],
    };
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const connector = new PostgresConnector({ query });
    expect(() => connector.prepareGuardedWrites(plan)).toThrow(
      UnsupportedCapabilityError,
    );
    expect(() => compilePgMutationPlan(plan)).toThrow(UnsupportedCapabilityError);
    await expect(connector.executeMutationPlan(plan)).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("refuses unsupported direct steps but preserves explicit plans' own guarded builders", async () => {
    const { third } = writes();
    const guards = [guardQuery("SELECT 1")];
    const buildGuardedQuery = vi.fn(() => ({
      sql: "DELETE FROM pending WHERE FALSE",
      params: [],
    }));
    const explicit = { ...third.spec, driverOptions: {}, buildGuardedQuery };
    const top = {
      ...third.spec,
      driverOptions: { types: pgTextTypes, singletripTopLevel: new PgTopLevelWrite() },
    };
    const unsupported = step("insert", "INSERT INTO t (id) VALUES (DEFAULT), ($1)", [2]);
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const connector = new PostgresConnector({ query });
    expect(() =>
      connector.prepareGuardedWrites({ guards: [], steps: [third.spec] }),
    ).toThrow(UnsupportedCapabilityError);
    expect(() => connector.prepareGuardedWrites({ guards, steps: [explicit] })).toThrow(
      UnsupportedCapabilityError,
    );
    for (const steps of [
      [third.spec, explicit],
      [top],
      [unsupported.spec],
      [third.spec, third.spec],
    ]) {
      const plan = { guards, steps };
      expect(() => connector.prepareGuardedWrites(plan)).toThrow(
        UnsupportedCapabilityError,
      );
      expect(() => compilePgMutationPlan(plan)).toThrow(UnsupportedCapabilityError);
      await expect(connector.executeMutationPlan(plan)).rejects.toBeInstanceOf(
        UnsupportedCapabilityError,
      );
    }
    expect(query).not.toHaveBeenCalled();
    expect(buildGuardedQuery).not.toHaveBeenCalled();
    expect(compilePgMutationPlan({ guards, steps: [explicit] }).sql).toContain(
      "DELETE FROM pending WHERE FALSE",
    );
    expect(buildGuardedQuery).toHaveBeenCalledOnce();
  });

  it("checks the guard count and combined bind count including snapshot reads", () => {
    const { third } = writes();
    const connector = new PostgresConnector({
      query: () => Promise.resolve({ rows: [] }),
    });
    const steps = [third.spec];
    const many = Array.from({ length: 101 }, () => guardQuery("SELECT 1"));
    expect(() => connector.prepareGuardedWrites({ guards: many, steps })).toThrow(
      /100 guards/u,
    );
    const params = Array.from({ length: 65_534 }, (_, i) => i + 1);
    const sql =
      "SELECT 1 WHERE 1 IN (" + params.map((i) => "$" + String(i)).join(",") + ")";
    const guards = [guardQuery(sql, params)];
    connector.prepareGuardedWrites({ guards, steps });
    expect(() =>
      connector.prepareGuardedWrites({
        guards,
        steps,
        snapshotReads: [snapshot("SELECT * FROM stock WHERE id=$1", [42])],
      }),
    ).toThrow(/65535/u);
  });
});

describe("PostgreSQL transport for independent driver writes", () => {
  it("counts affected rows separately, retaining positional values and type identifiers", async () => {
    const { first, second, third, steps } = writes();
    const fields = {
      names: ["x", "x"],
      types: "0000000200000017ffffffff00000014ffffffff",
      rows: ["(10,45)"],
    };
    const query = vi.fn<PgDriverClient["query"]>(() =>
      Promise.resolve({ rows: [[true, [], "2", fields, "0"]] }),
    );
    const connector = new PostgresConnector({ query });
    connector.assertIndependentWrites(steps);
    const result = await connector.executeMutationPlan({ guards: [], steps });
    expect(query).toHaveBeenCalledTimes(1);
    const config = query.mock.calls[0]?.[0];
    expect(config?.rowMode).toBe("array");
    expect(config?.values).toEqual([1, 2, 45, 10, 8]);
    const sql = config?.text;
    expect(sql).toContain("UPDATE stock SET amount=$3 WHERE id=$4 RETURNING id");
    expect(sql).toContain("VALUES ($1, '$2'), ($2, '$1')\nRETURNING 1)");
    expect(sql).toContain("DELETE FROM pending WHERE id=$5\nRETURNING 1)");
    expect(sql).toContain('(SELECT count(*)::text FROM "_st_s0") AS "s0"');
    expect(sql).toContain('(SELECT count(*)::text FROM "_st_s2") AS "s2"');
    expect(first.marker.rowCount).toBe(2);
    expect(third.marker.rowCount).toBe(0);
    expect(result.stepRows.insert).toEqual([]);
    expect(result.stepRows.delete).toEqual([]);
    const rows = result.stepRows[second.spec.name] ?? [];
    expect(decodePgFields(rows, undefined)).toEqual([[10, "45"]]);
    expect(
      decodePgFields(rows, { getTypeParser: (oid) => (value) => [oid, value] }),
    ).toEqual([
      [
        [23, "10"],
        [20, "45"],
      ],
    ]);
  });

  it("uses the native command tag for one queued write without rewriting the statement", async () => {
    const { first } = writes();
    const query = vi.fn(() => Promise.resolve({ rows: [], rowCount: 2 }));
    const connector = new PostgresConnector({ query });
    const result = await connector.executeMutationPlan({
      guards: [],
      steps: [first.spec],
    });
    expect(query).toHaveBeenCalledExactlyOnceWith({
      text: first.spec.unguardedQuery.sql,
      values: [1, 2],
      rowMode: "array",
      types: pgTextTypes,
    });
    expect(result.stepRows.insert).toEqual([]);
    expect(first.marker.rowCount).toBe(2);
  });

  it("keeps the existing empty projections for explicit mutation steps", () => {
    const { first, third } = writes();
    const steps = [first.spec, third.spec].map((spec) => ({
      ...spec,
      driverOptions: { types: pgTextTypes },
    }));
    const { sql } = compilePgMutationPlan({ guards: [], steps });
    expect(sql).toContain(`'[]'::json AS "s0", '[]'::json AS "s1"`);
    expect(sql).not.toContain("RETURNING 1");
    expect(sql).not.toContain("count(*)");
  });

  it("blocks malformed markers and mixed explicit plans with or without guards", async () => {
    const { first, third } = writes();
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const connector = new PostgresConnector({ query });
    const guard = { name: "deny", query: { sql: "SELECT 1 WHERE FALSE", params: [] } };
    const explicit = { ...third.spec, driverOptions: {} };
    const malformed = { ...third.spec, driverOptions: { singletripBatch: third.marker } };
    for (const plan of [
      { guards: [guard], steps: [malformed] },
      { guards: [guard], steps: [first.spec, explicit] },
      { guards: [], steps: [first.spec, explicit] },
      { guards: [], steps: [malformed] },
    ]) {
      await expect(connector.executeMutationPlan(plan)).rejects.toBeInstanceOf(
        UnsupportedCapabilityError,
      );
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each([undefined, null, [], "1.5", "-1", "9007199254740992"])(
    "refuses invalid affected row metadata in case %#",
    (value) => {
      const marker = new PgBatchWrite();
      expect(() => {
        marker.setAffectedRows(value);
      }).toThrow(/affected row count/u);
      expect(marker.rowCount).toBeUndefined();
    },
  );
});

describe("PostgreSQL transport for pre-write snapshot reads", () => {
  it("keeps a singleton write in the envelope and returns typed read slots in caller order", async () => {
    const { second } = writes();
    const steps = [second.spec];
    const snapshotReads = [
      snapshot('SELECT id AS "__proto__", amount FROM stock WHERE id=$1;', [10]),
      snapshot("SELECT * FROM stock WHERE id=$1", [999]),
      snapshot(
        'SELECT id AS "v", amount AS "v" FROM stock WHERE id=$2 AND amount=$1 LIMIT 1;',
        [37, 10],
        "array",
      ),
    ];
    const types = "0000000200000017ffffffff00000014ffffffff";
    const updated = { names: ["x", "x"], types, rows: ["(10,45)"] };
    const old = JSON.stringify({ names: ["__proto__", "amount"], types }) + "\n(10,37)";
    const empty = JSON.stringify({ names: null, types }) + "\n";
    const positional = JSON.stringify({ names: ["v", "v"], types }) + "\n(10,37)";
    const query = vi.fn<PgDriverClient["query"]>(() =>
      Promise.resolve({ rows: [[true, [], updated, old, empty, positional]] }),
    );
    const connector = new PostgresConnector({ query });
    connector.assertIndependentWrites(steps);
    connector.assertSnapshotReads(snapshotReads, steps);
    const response = await connector.executeMutationPlan({
      guards: [],
      steps,
      snapshotReads,
    });
    expect(query).toHaveBeenCalledTimes(1);
    const config = query.mock.calls[0]?.[0];
    expect(config?.values).toEqual([45, 10, 10, 999, 37, 10]);
    expect(config?.rowMode).toBe("array");
    const sql = config?.text;
    expect(sql).toContain('WITH "_st_s0" AS (UPDATE stock SET amount=$1 WHERE id=$2');
    expect(sql).toContain('SELECT id AS "__proto__", amount FROM stock WHERE id=$3)');
    expect(sql).toContain("SELECT * FROM stock WHERE id=$4)");
    expect(sql).toContain("FROM stock WHERE id=$6 AND amount=$5 LIMIT 1)");
    expect(sql?.match(/string_agg\(/gu)).toHaveLength(3);
    expect(decodePgFields(response.stepRows.update ?? [], undefined)).toEqual([
      [10, "45"],
    ]);
    const [objectRows, emptyRows, arrayRows] = response.snapshotRows ?? [];
    expect(decodePgFields(objectRows ?? [], undefined)).toStrictEqual([
      { ["__proto__"]: 10, amount: "37" },
    ]);
    expect(emptyRows).toStrictEqual([]);
    expect(
      decodePgFields(arrayRows ?? [], {
        getTypeParser: (oid) => (value) => [oid, value],
      }),
    ).toStrictEqual([
      [
        [23, "10"],
        [20, "37"],
      ],
    ]);
  });

  it("places read slots after all non-returning write counts", async () => {
    const { first, third } = writes();
    const read = snapshot("SELECT label FROM events WHERE id=$1", [7]);
    const old = '{"names":["label"],"types":"0000000100000019ffffffff"}\n(ready)';
    const query = vi.fn<PgDriverClient["query"]>(() =>
      Promise.resolve({ rows: [[true, [], "2", "0", old]] }),
    );
    const result = await new PostgresConnector({ query }).executeMutationPlan({
      guards: [],
      steps: [first.spec, third.spec],
      snapshotReads: [read],
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0].values).toEqual([1, 2, 8, 7]);
    expect(query.mock.calls[0]?.[0].text).toContain(
      "SELECT label FROM events WHERE id=$4",
    );
    expect([first.marker.rowCount, third.marker.rowCount]).toEqual([2, 0]);
    expect(decodePgFields(result.snapshotRows?.[0] ?? [], undefined)).toEqual([
      { label: "ready" },
    ]);
  });

  it("rejects guard reads, missing driver metadata and locking reads in preflight", () => {
    const { first } = writes();
    const read = snapshot("SELECT 1");
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const connector = new PostgresConnector({ query });
    for (const invalid of [
      { ...read, label: "guard:membership" },
      { ...read, driverOptions: {} },
      { ...read, driverOptions: { types: {} } },
      snapshot("SELECT * FROM stock FOR UPDATE SKIP LOCKED"),
    ]) {
      expect(() => {
        connector.assertSnapshotReads([read, invalid], [first.spec]);
      }).toThrow(UnsupportedCapabilityError);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("also checks mixed plans supplied directly to the compiler or connector", async () => {
    const { first } = writes();
    const write = first.spec;
    const read = snapshot("SELECT 1");
    const plan = { guards: [], steps: [write], snapshotReads: [read] };
    const guard = { name: "deny", query: { sql: "SELECT 1 WHERE FALSE", params: [] } };
    const topLevel = { types: pgTextTypes, singletripTopLevel: new PgTopLevelWrite() };
    const plans: MutationPlanSpec[] = [
      { ...plan, guards: [guard], snapshotReads: [{ ...read, label: "guard:deny" }] },
      { ...plan, steps: [] },
      { ...plan, steps: [{ ...write, driverOptions: { types: pgTextTypes } }] },
      { ...plan, steps: [{ ...write, driverOptions: topLevel }] },
      {
        ...plan,
        steps: [{ ...write, driverOptions: { ...write.driverOptions, ...topLevel } }],
      },
      { ...plan, steps: [step("delete", "DELETE FROM pending", []).spec] },
      { ...plan, snapshotReads: [{ ...read, label: "guard:deny" }] },
      { ...plan, snapshotReads: [snapshot("SELECT * FROM stock FOR SHARE")] },
    ];
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const connector = new PostgresConnector({ query });
    for (const invalid of plans) {
      expect(() => compilePgMutationPlan(invalid)).toThrow(UnsupportedCapabilityError);
      await expect(connector.executeMutationPlan(invalid)).rejects.toBeInstanceOf(
        UnsupportedCapabilityError,
      );
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("never substitutes an empty read or retries when its wire result is missing", async () => {
    const { first } = writes();
    const query = vi.fn(() => Promise.resolve({ rows: [[true, [], "2"]] }));
    const response = new PostgresConnector({ query }).executeMutationPlan({
      guards: [],
      steps: [first.spec],
      snapshotReads: [snapshot("SELECT 1")],
    });
    await expect(response).rejects.toThrow(/snapshot read result/u);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
