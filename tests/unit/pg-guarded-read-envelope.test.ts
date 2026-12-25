import { describe, expect, it, vi } from "vitest";
import { GuardRejectedError, UnsupportedCapabilityError } from "../../src/index.ts";
import type { ReadBatchItem } from "../../src/index.ts";
import { PostgresConnector } from "../../src/connectors/pg/index.ts";
import type { PgDriverClient } from "../../src/connectors/pg/index.ts";
import { decodePgFields, pgTextTypes } from "../../src/connectors/pg/pg-text-rows.ts";

function setup(row: readonly unknown[]) {
  const query = vi.fn<PgDriverClient["query"]>(() => Promise.resolve({ rows: [row] }));
  return { connector: new PostgresConnector({ query }), query };
}

function read(
  sql: string,
  params: readonly unknown[] = [],
  options: Partial<ReadBatchItem<readonly unknown[]>> = {},
): ReadBatchItem<readonly unknown[]> {
  return {
    label: "read",
    payload: { sql, params },
    decodeRows: (rows) => rows,
    ...options,
  };
}

function admission() {
  return {
    name: "auth:session",
    query: { sql: "SELECT id FROM members WHERE id=$1;", params: [10] },
  };
}

function records(names: string[], oids: number[], data: string) {
  const hex = (n: number) => n.toString(16).padStart(8, "0");
  const types = hex(oids.length) + oids.map((oid) => hex(oid) + "ffffffff").join("");
  return JSON.stringify({ names, types }) + "\n" + data;
}

describe("Automatic read guard envelopes", () => {
  it("checks guards in order before projecting any rows, without sharing guard input", async () => {
    const active = admission();
    const guards = [
      active,
      {
        name: "role:member",
        query: {
          sql: "SELECT 1 FROM members WHERE id=$2 AND role=$1",
          params: ["owner", 10],
        },
      },
    ];
    const firstParams = [10];
    const items = [
      read(
        'SELECT id AS "__proto__", role FROM members WHERE id=$1 LIMIT 1;',
        firstParams,
        {
          driverOptions: { types: pgTextTypes },
        },
      ),
      read('SELECT id AS "v", qty AS "v" FROM ledger WHERE id=$1', [42], {
        resultMode: "array",
        driverOptions: {
          types: { getTypeParser: (oid: number) => (value: string) => [oid, value] },
        },
      }),
      read("SELECT 1 WHERE FALSE"),
    ];
    const { connector, query } = setup([
      true,
      "[true,true]",
      records(["__proto__", "role"], [23, 25], "(10,owner)"),
      records(["v", "v"], [23, 20], "(42,9007199254740993)"),
      records([], [], ""),
    ]);
    const dispatch = connector.prepareGuardedReads(guards, items);
    expect(query).not.toHaveBeenCalled();
    active.query.sql = "SELECT 1 WHERE FALSE";
    active.query.params[0] = 100;
    firstParams[0] = 99;
    const [first, second, empty] = await dispatch();
    expect(query).toHaveBeenCalledTimes(1);
    const command = query.mock.calls[0]?.[0];
    expect(command?.values).toStrictEqual([10, "owner", 10, 10, 42]);
    expect(command?.rowMode).toBe("array");
    const sql = command?.text;
    expect(sql).toContain(
      '"_st_g0" AS (SELECT EXISTS(SELECT id FROM members WHERE id=$1)',
    );
    expect(sql).toContain(
      'CASE WHEN "_st_g0"."ok" THEN EXISTS(SELECT 1 FROM members WHERE id=$3 AND role=$2)',
    );
    expect(sql).toContain("FROM members WHERE id=$4 LIMIT 1)");
    expect(sql).toContain("FROM ledger WHERE id=$5)");
    expect(sql).not.toContain("_st_shared_r");
    expect(
      sql?.match(
        /CASE WHEN \(SELECT "all_passed" FROM "_st_guard_summary"\) THEN \(WITH/gu,
      ),
    ).toHaveLength(3);
    expect(decodePgFields(first ?? [], undefined)).toStrictEqual([
      { ["__proto__"]: 10, role: "owner" },
    ]);
    expect(second).toStrictEqual([
      [
        [23, "42"],
        [20, "9007199254740993"],
      ],
    ]);
    expect(empty).toStrictEqual([]);
  });

  it.each([
    [[false, false], "auth:session", 401],
    [[true, false], "role:editor", 403],
  ] as const)(
    "rejects the first failed guard before any decoder, case %#",
    async (flags, name, status) => {
      const { connector, query } = setup([false, flags, "invalid header", null]);
      const getTypeParser = vi.fn();
      const decodeRows = vi.fn((rows: readonly unknown[]) => rows);
      const item = read("SELECT id FROM members WHERE id=$1", [10], {
        driverOptions: { types: { getTypeParser } },
        decodeRows,
      });
      const guards = [admission(), { ...admission(), name: "role:editor" }];
      const dispatch = connector.prepareGuardedReads(guards, [item, item]);
      const result = dispatch();
      await expect(result).rejects.toBeInstanceOf(GuardRejectedError);
      await expect(result).rejects.toMatchObject({ failedGuards: [name], status });
      expect(query).toHaveBeenCalledTimes(1);
      expect(decodeRows).not.toHaveBeenCalled();
      expect(getTypeParser).not.toHaveBeenCalled();
    },
  );

  it("preserves default object and array parsers and explicit low-level cast modes", async () => {
    const { connector, query } = setup([
      true,
      [true],
      records(["id", "n"], [23, 20], "(5,9007199254740993)"),
      records(["id", "day"], [23, 1082], "(5,2026-02-01)"),
      '[["9007199254740993"]]',
    ]);
    const items = [
      read("SELECT id, n FROM ledger"),
      read("SELECT id, day FROM ledger", [], { resultMode: "array" }),
      read("SELECT n FROM ledger", [], {
        resultMode: "array",
        columnCastModes: ["text"],
      }),
    ];
    const result = await connector.prepareGuardedReads([admission()], items)();
    expect(result).toStrictEqual([
      [{ id: 5, n: "9007199254740993" }],
      [[5, "2026-02-01"]],
      [["9007199254740993"]],
    ]);
    expect(query.mock.calls[0]?.[0].text).toContain('"_st_q2"."c0"::text');
  });

  it("keeps PK coalescing behind the gate and routes rows before custom parser callbacks", async () => {
    const { connector, query } = setup([
      true,
      [true],
      records(["id", "label", "position"], [23, 25, 25], "(12,second,2)(11,first,1)"),
      records(["ok"], [23], "(1)"),
    ]);
    const singletripSchemaMetadata = {
      books: { tableName: "books", primaryKey: ["id"] },
    };
    const parse = vi.fn((value: string) => "custom:" + value);
    const items = [
      read("SELECT label AS title FROM books WHERE id = $1", [11], {
        driverOptions: {
          singletripSchemaMetadata,
          types: { getTypeParser: () => parse },
        },
      }),
      read("SELECT 1 AS ok"),
      read("SELECT label, id FROM books WHERE id = $1", [12], { resultMode: "array" }),
      read("SELECT label FROM books WHERE id = $1", [13]),
    ];
    const saved = vi.fn();
    const result = await connector.prepareGuardedReads([admission()], items)(saved);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0].values).toEqual([10, [11, 12, 13]]);
    expect(query.mock.calls[0]?.[0].text).toContain("ANY($2)");
    expect(query.mock.calls[0]?.[0].text).toContain(
      'THEN (WITH "_st_rows" AS MATERIALIZED (WITH "_st_pk_rows"',
    );
    expect(saved).toHaveBeenCalledExactlyOnceWith(2);
    expect(parse).toHaveBeenCalledExactlyOnceWith("first");
    expect(result).toStrictEqual([
      [{ title: "custom:first" }],
      [{ ok: 1 }],
      [["second", 12]],
      [],
    ]);
  });

  it("checks both original and physical queries synchronously before optimization", () => {
    const { connector, query } = setup([]);
    const good = read("SELECT id FROM books WHERE id = $1", [12]);
    const invalid = read("SELECT id FROM books WHERE id = $1 FOR UPDATE", [12]);
    const unbound = read("SELECT id FROM books WHERE id = $2", [12]);
    for (const unsafe of [invalid, unbound]) {
      expect(() =>
        connector.prepareGuardedReads([admission()], [good], [good, unsafe]),
      ).toThrow(UnsupportedCapabilityError);
      expect(() =>
        connector.prepareGuardedReads([admission()], [unsafe], [good]),
      ).toThrow(UnsupportedCapabilityError);
    }
    expect(() => connector.prepareGuardedReads([], [good])).toThrow(
      UnsupportedCapabilityError,
    );
    expect(() => connector.prepareGuardedReads([admission()], [], [good])).toThrow(
      UnsupportedCapabilityError,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("rejects a missing result cell instead of trusting an empty array", async () => {
    const { connector, query } = setup([true, [true]]);
    const dispatch = connector.prepareGuardedReads([admission()], [read("SELECT 1")]);
    await expect(dispatch()).rejects.toThrow("Missing guarded PostgreSQL read result");
    expect(query).toHaveBeenCalledTimes(1);
  });
});
