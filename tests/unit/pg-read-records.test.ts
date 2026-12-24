import { describe, expect, it } from "vitest";
import {
  decodePgFields,
  parsePgReadRecords,
  parsePgTextRows,
} from "../../src/connectors/pg/pg-text-rows.ts";

const header = {
  names: ["__proto__", "label", "value"],
  types: "0000000300000019ffffffff00000019ffffffff00000017ffffffff",
};
const prefix = JSON.stringify(header) + "\n";

describe("PostgreSQL record decoding", () => {
  it("returns independent rows and respects prototype-like aliases", () => {
    const raw = parsePgReadRecords(prefix + '(data,"",42)(,,)', "object");
    const rows = decodePgFields(raw, undefined);
    const tagged = decodePgFields(raw, {
      getTypeParser: (oid) => (value) => String(oid) + ":" + value,
    });
    expect(rows).toStrictEqual([
      { ["__proto__"]: "data", label: "", value: 42 },
      { ["__proto__"]: null, label: null, value: null },
    ]);
    expect(tagged[0]).toStrictEqual({
      ["__proto__"]: "25:data",
      label: "25:",
      value: "23:42",
    });
    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
  });

  it("reads JSON cells in guarded mutations using the same record semantics", () => {
    const records = ['("a,b","x""y",12)', '(," \\\\ ",)'];
    const json = JSON.stringify({ ...header, rows: records });
    const rows = parsePgTextRows(json, "array");
    expect(rows).toStrictEqual(parsePgReadRecords(prefix + records.join(""), "array"));
    expect(decodePgFields(rows, undefined)).toStrictEqual([
      ["a,b", 'x"y', 12],
      [null, " \\ ", null],
    ]);
  });

  it.each([
    "bad",
    "(x,y)",
    "(x,y,z,more)",
    "(x,y,z)tail",
    '("unclosed,y,z)',
    '(a,"b\\c",d)',
    "(x,y,z",
  ])("rejects malformed or partial records %s", (row) => {
    expect(() => parsePgReadRecords(prefix + row, "object")).toThrow();
  });

  it("rejects incomplete or inconsistent metadata", () => {
    expect(() => parsePgReadRecords("()", "array")).toThrow();
    expect(() => parsePgReadRecords("{}\n()", "array")).toThrow();
    expect(() =>
      parsePgReadRecords(prefix.replace("00000003", "00000001") + "(a,b,1)", "array"),
    ).toThrow();
  });
});
