import { describe, expect, it, vi } from "vitest";
import {
  canonicalizePgReadPayload,
  createPgSession,
  type PgDriverClient,
} from "../../src/connectors/pg/index.ts";
import { hasVolatileSqlFunction } from "../../src/index.ts";

function setup(guarded: boolean, cells: readonly string[] = ["\n", "\n"]) {
  const query = vi.fn<PgDriverClient["query"]>(({ text }) => {
    if (!guarded && !text.includes(' AS "r0"')) {
      return Promise.resolve({ rows: [] });
    }
    const status = guarded ? [true, [true]] : [];
    return Promise.resolve({ rows: [[...status, ...cells]] });
  });
  const session = createPgSession({
    client: { query },
    sessionOptions: {
      schemaMetadata: { books: { tableName: "books", primaryKey: ["id"] } },
    },
  });
  if (guarded) {
    session.addContextGuard("auth", { sql: "SELECT 1", params: [] });
  }
  return { session, query };
}

describe.each([false, true])("PostgreSQL read optimization with guard=%s", (guarded) => {
  it.each(["current_timestamp AS t", "false AS allowed", "id, TRUE AS ok", "NULL"])(
    "keeps %s in each primary-key lookup",
    async (projection) => {
      const { session, query } = setup(guarded);
      const sql = "SELECT " + projection + " FROM books WHERE id=$1";
      await Promise.all([session.db.query(sql, [11]), session.db.query(sql, [12])]);
      expect(query).toHaveBeenCalledTimes(1);
      const sent = query.mock.calls[0]?.[0];
      expect(sent?.text).not.toContain("_st_pk_rows");
      expect(sent?.text).toContain(sql);
      expect(sent?.text).toContain(sql.replace("$1", "$2"));
      expect(sent?.values).toEqual([11, 12]);
      expect(session.metrics().deduplicatedStatements).toBe(0);
    },
  );

  it("still coalesces real quoted columns with the same spelling", async () => {
    const { session, query } = setup(guarded);
    const sql = 'SELECT "current_timestamp", "false" AS allowed FROM books WHERE id=$1';
    await Promise.all([session.db.query(sql, [11]), session.db.query(sql, [12])]);
    expect(query).toHaveBeenCalledTimes(1);
    const sent = query.mock.calls[0]?.[0];
    expect(sent?.text).toContain("_st_pk_rows");
    expect(sent?.values).toEqual([[11, 12]]);
  });

  it("evaluates quoted random twice in one trip and returns separate results", async () => {
    const records = (value: string) =>
      '{"names":["r"],"types":"00000001000002bdffffffff"}\n(' + value + ")";
    const { session, query } = setup(guarded, [records("0.25"), records("0.75")]);
    const sql = 'SELECT pg_catalog."random"() AS r';
    const results = await Promise.all([session.db.query(sql), session.db.query(sql)]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0].text.split(sql)).toHaveLength(3);
    expect(session.metrics().deduplicatedStatements).toBe(0);
    expect(results.map((result) => result.rows)).toEqual([[{ r: 0.25 }], [{ r: 0.75 }]]);
  });
});

describe("PostgreSQL lexical distinctions", () => {
  it.each(["= $1", "IN ($1)", "= ANY($1)"])(
    "keeps SQL values out of the column position in predicates using %s",
    (predicate) => {
      const canonical = (lhs: string) =>
        canonicalizePgReadPayload({
          sql: "SELECT id FROM books WHERE " + lhs + " " + predicate,
          params: [predicate.includes("ANY") ? ["alice"] : "alice"],
        });
      expect(canonical("current_user")).toBeNull();
      expect(canonical('"current_user"')).not.toBeNull();
    },
  );

  it.each([
    "true",
    "FALSE",
    "null",
    "USER",
    "current_role",
    "current_user",
    "current_date",
    "current_time",
    "current_timestamp",
    "current_schema",
    "current_catalog",
    "session_user",
    "system_user",
    "localtime",
    "localtimestamp",
  ])("excludes unqualified SQL value %s from column-based fingerprints", (keyword) => {
    const canonical = (projection: string) =>
      canonicalizePgReadPayload({
        sql: "SELECT " + projection + " AS flag FROM books WHERE id=$1",
        params: [1],
      });
    expect(canonical(keyword)).toBeNull();
    expect(canonical('"' + keyword + '"')).not.toBeNull();
    expect(canonical("books." + keyword)).not.toBeNull();
  });

  it.each([
    'SELECT "random" ()',
    'SELECT "pg_catalog"."clock_timestamp" /* gap */ ()',
    "SELECT \"nextval\"('seq')",
    'SELECT schema_name."uuid_generate_v7"()',
  ])("detects quoted volatile calls in %s", (sql) => {
    expect(hasVolatileSqlFunction(sql)).toBe(true);
  });

  it.each([
    'SELECT "random" FROM books WHERE id=ANY($1)',
    'SELECT "random()" FROM books',
    'SELECT "not random"()',
    'SELECT "my""random"()',
    'SELECT \'"random"()\', $$ "nextval"() $$ /* "clock_timestamp"() */',
  ])("does not mistake identifier or literal contents for a call in %s", (sql) => {
    expect(hasVolatileSqlFunction(sql)).toBe(false);
  });
});
