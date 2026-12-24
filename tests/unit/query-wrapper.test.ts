import { transformSingleTripFused } from "singletrip/compiler";
import { describe, expect, it } from "vitest";

const lookup = 'this.session.db.query("SELECT id FROM items WHERE id = $1", [id])';
const update =
  'this.session.db.query("UPDATE items SET n=n+1 WHERE id=$1 RETURNING n", [id])';

function compile(
  body: string,
  workflow = "return await repo.load(id);",
  session = "PgSingleTripSession",
) {
  const source = `
    import type { PgSingleTripSession } from "singletrip/pg";
    import type { DrizzlePgSession } from "singletrip/drizzle";
    import { eq } from "drizzle-orm";
    class Repo {
      constructor(private readonly session: ${session}) {}
      async load(id: string) { ${body} }
    }
    async function run(repo: Repo, id: string, session: PgSingleTripSession) {
      "use singletrip";
      ${workflow}
    }
  `;
  return transformSingleTripFused(source, { fileName: "repo.ts" }).code;
}

describe("inference for repository query results", () => {
  it.each([
    `const row = (await ${lookup}).rows[0]; return row;`,
    `const { rows: [first] } = await ${lookup}; return first ?? null;`,
    `const { rows } = await ${lookup}; const [row] = rows; return row?.id;`,
    `const result = await ${lookup}; return { item: result.rows[0], rows: result.rows };`,
    `const result = await ${lookup}; return result.rows.map(row => row.id);`,
    `const result = await ${lookup}; return result.rows.map(({ id }) => id);`,
    `const db = this.session.db; const args = [id]; const sql = "SELECT $1::text AS id";
     const first = await db.query(sql, args); return first.rows;`,
    `const first = await ${lookup};
     const second = await this.session.db.query("SELECT $1::text AS id", [first.rows[0]?.id]);
     return { first: first.rows[0], second: second.rows[0] };`,
    `const { rows } = await ${lookup}; const ids = rows.map(r => r.id);
     return this.session.db.query("SELECT * FROM items WHERE id = ANY($1)", [ids]);`,
  ])("recognizes %s", (body) => {
    expect(compile(body)).toContain("hasWrites: false");
  });

  it("recognizes known ORM row lists and first-row destructuring", () => {
    const body = `const where = eq(items.id, id);
      const [item] = await this.session.db.select().from(items).where(where);
      return item;`;
    expect(compile(body, undefined, "DrizzlePgSession")).toContain("hasWrites: false");
  });

  it.each([
    ["rows.map(row => row.id)", "value.length >= 2"],
    ["rows", "1 === value.length"],
    ["rows", "value.length < value.length"],
    ["rows", "value.length === 0 || value.length > 3"],
    ["rows", "value"],
    ["rows.map(row => row.id)", "!value"],
    ["rows.map(row => row.id)", "value === null"],
    ["rows[0]?.id", "value.length === 0"],
    ["rows[0]", "value.id.length === 0"],
    ["rows[0]", "value.length === 0"],
  ])("requires real data to test %s with %s before an update", (result, guard) => {
    expect(() =>
      compile(
        `const { rows } = await ${lookup}; return ${result};`,
        `const value = await repo.load(id); if (${guard}) return null; return session.db.query("UPDATE items SET n=0");`,
      ),
    ).toThrow(/before a mutation/u);
  });

  it("keeps a comparison against zero for a column map in one stage", () => {
    expect(
      compile(
        `const { rows } = await ${lookup}; return rows.map(row => row.id);`,
        'const ids = await repo.load(id); if (ids.length === 0) return null; return session.db.query("UPDATE items SET n=0");',
      ),
    ).toContain(".exists(ids)");
  });

  it("does not capture an inferred list length through a local alias", () => {
    expect(() =>
      compile(
        `const { rows } = await ${lookup}; return rows;`,
        'const ids = await repo.load(id); const count = ids.length; if (count < 2) return null; return session.db.query("UPDATE items SET n=0");',
      ),
    ).toThrow(/before a mutation/u);
  });

  it("classifies a projected update as a mutation for guard and snapshot checks", () => {
    const body = `const changed = await ${update}; return changed.rows[0];`;
    expect(compile(body)).toContain("hasWrites: true");
    const read = 'session.db.query("SELECT 1")';
    expect(() => compile(body, `await repo.load(id); return ${read};`)).toThrow(
      /read after mutation/u,
    );
    expect(() =>
      compile(body, `await /* @singletrip-barrier */ post(); return repo.load(id);`),
    ).toThrow(/external barrier/u);
    expect(() =>
      compile(
        body,
        `const rows = await ${read}; if (rows.rows[0].n + 1 > 0) return; return repo.load(id);`,
      ),
    ).toThrow(/before a mutation/u);
    expect(() =>
      compile(
        `const r = await ${lookup}; return r.rows;`,
        'await session.db.query("DELETE FROM items"); return repo.load(id);',
      ),
    ).toThrow(/read after mutation/u);
  });

  it.each([
    `const stmt = effect(); return ${lookup};`,
    `const x = state.hits++; return ${lookup};`,
    `const value = await unknown(); return ${lookup};`,
    `const result = ${lookup}; return result;`,
    `let result = await ${lookup}; return result.rows;`,
    `const result = await ${lookup}; send(result.rows); return result;`,
    `const result = await ${lookup}; if (result.rows[0]) return result; return null;`,
    `const result = await ${lookup}; return unknown;`,
    `const result = await ${lookup}; return { item: result.rows, then: effect };`,
    `const result = await ${lookup}; return result.rowCount;`,
    `const result = await ${lookup}; return result.rows.length;`,
    `const result = await ${lookup}; return result.rows[1];`,
    `const result = await ${lookup}; return result.rows[key()];`,
    `const result = await ${lookup}; return result.rows[0]?.id + 1;`,
    `const result = await ${lookup}; return result.rows[0]?.id ?? 5;`,
    `const result = await ${lookup}; return result.rows.filter(r => r.id);`,
    `const result = await ${lookup}; return result.rows.map(r => effect(r.id));`,
    `const result = await ${lookup}; return result.rows.map(r => ++r.id);`,
    `const result = await ${lookup}; return result.rows.map(async r => r.id);`,
    `const result = await ${lookup}; return result.rows.map(r => r.id + 1);`,
    `const result = await ${lookup}; return result.rows.map(r => other.id);`,
    `const result = await ${lookup}; return result.rows.map(({id = notify()}) => id);`,
    `const result = await ${lookup}; return id.map(r => r.id);`,
    `const {rows: [item = notify()] } = await ${lookup}; return item;`,
    `const [item, ...rest] = (await ${lookup}).rows; return item;`,
    `const result = await ${lookup}; return this.session.db.query("SELECT $1", [result.rows.length]);`,
    `const result = await ${update}; return ${lookup};`,
    `const result = await ${lookup}; return ${update};`,
    `const result = await ${update}; return ${update};`,
    'const r = await this.session.db.query("SELECT 1", afterQuery); return r.rows;',
    'const r = await this.session.db.query("SELECT 1", [], afterQuery); return r.rows;',
    'const r = await other.query("SELECT 1"); return r.rows;',
  ])("requires an explicit contract for %s", (body) => {
    expect(() => compile(body)).toThrow(/load/u);
  });
});
