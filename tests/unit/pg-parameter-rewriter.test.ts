import { describe, expect, it } from "vitest";
import {
  offsetPgParameters,
  stripTrailingSemicolon,
} from "../../src/connectors/postgres/index.ts";

describe("offsetPgParameters", () => {
  it("shifts positional parameters while ignoring quoted literals and comments", () => {
    const input = [
      `SELECT $1, '$1 is literal ''$2''', E'escaped \\' $3', "col$4",`,
      `$$dollar $5 body$$, $tag$tagged $6 body$tag$,`,
      `-- line comment $7`,
      `/* outer /* nested $8 */ still comment $9 */`,
      `$10, $2 FROM "items" WHERE "id" = $1;`,
    ].join("\n");

    const shifted = offsetPgParameters(stripTrailingSemicolon(input), 5);

    expect(shifted).toContain("SELECT $6,");
    expect(shifted).toContain(`'$1 is literal ''$2'''`);
    expect(shifted).toContain(`E'escaped \\' $3'`);
    expect(shifted).toContain(`"col$4"`);
    expect(shifted).toContain("$$dollar $5 body$$");
    expect(shifted).toContain("$tag$tagged $6 body$tag$");
    expect(shifted).toContain("-- line comment $7");
    expect(shifted).toContain("/* outer /* nested $8 */ still comment $9 */");
    expect(shifted).toContain(`$15, $7 FROM "items" WHERE "id" = $6`);
    expect(shifted.endsWith(";")).toBe(false);
  });

  it("returns original SQL untouched when offset is zero", () => {
    const sqlText = `SELECT * FROM "users" WHERE "id" = $1`;
    expect(offsetPgParameters(sqlText, 0)).toBe(sqlText);
  });
});
