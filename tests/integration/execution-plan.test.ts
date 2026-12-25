import { beforeAll, describe, expect, it } from "vitest";
import { executeCompiledFusePlan, generateUuidV7 } from "singletrip";
import type { SessionOptions } from "singletrip";
import { createPgSession, pgSql } from "singletrip/pg";
import { withDrizzle } from "singletrip/drizzle";
import { eq } from "drizzle-orm";
import { pgTable, text, uuid } from "drizzle-orm/pg-core";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const { requirePool } = usePostgres(
  "CREATE TABLE books(id uuid PRIMARY KEY, title text NOT NULL)",
);
const first = generateUuidV7();
const second = generateUuidV7();
const get = "SELECT title FROM books WHERE id=$1";
const guard = pgSql`SELECT id FROM books WHERE id=${first}`;
const books = pgTable("books", {
  id: uuid("id").primaryKey(),
  title: text("title").notNull(),
});

beforeAll(async () => {
  await requirePool().query("INSERT INTO books VALUES ($1,'A'),($2,'B')", [
    first,
    second,
  ]);
});

function setup(sessionOptions: SessionOptions = {}) {
  const client = new RecordingPgClient(requirePool());
  const session = createPgSession({
    client,
    sessionOptions: {
      schemaMetadata: { books: { tableName: "books", primaryKey: ["id"] } },
      ...sessionOptions,
    },
  });
  function attempt() {
    const plan = session.inspectPlan();
    expect(client.queries).toHaveLength(1);
    expect(plan.roundTripsUsed).toBe(1);
    expect(plan.attempts).toHaveLength(1);
    expect(plan.attempts[0]?.trip).toBe(1);
    return plan.attempts[0];
  }
  return { session, db: session.db, client, attempt };
}

describe("Inspecting real PostgreSQL dispatches", () => {
  it("maps reductions back through a guard and duplicate callers", async () => {
    const { session, db, client, attempt } = setup();
    session.addContextGuard("auth:member", guard);
    const results = await Promise.all(
      [first, first, second].map((id) => db.query(get, [id])),
    );
    expect(results.map((r) => r.rows)).toEqual([
      [{ title: "A" }],
      [{ title: "A" }],
      [{ title: "B" }],
    ]);
    expect(attempt()).toMatchObject({
      source: "reads",
      status: "completed",
      operations: [
        { kind: "guard", label: "auth:member" },
        { kind: "read" },
        { kind: "read" },
        { kind: "read" },
      ],
      optimizations: [
        { kind: "deduplication", operations: [1, 2] },
        { kind: "primary-key-coalescing", operations: [1, 3] },
      ],
    });
    expect(client.executedSql[0]).toContain("_st_pk_rows");
    expect(client.executedSql[0]).toContain("_st_guard_summary");
    expect(JSON.stringify(session.inspectPlan())).not.toContain(first);
  });

  it("distinguishes a checked false outcome from a rejected direct call", async () => {
    const { session, db, client, attempt } = setup();
    const outcome = await session.readWithGuards(
      {
        available: pgSql`SELECT 1 FROM books WHERE id=${first} AND title=${"sold"}`,
      },
      () => db.query(get, [first]),
    );
    expect(outcome).toEqual({ ok: false, failedGuards: ["available"] });
    expect(client.executedSql[0]).toContain("_st_shared_r");
    expect(attempt()).toMatchObject({
      status: "completed",
      failedGuards: ["available"],
      optimizations: [{ kind: "guard-read-reuse", operations: [0, 1] }],
    });
  });

  it("reports selected passes only, including from the ORM view of the same session", async () => {
    const { session, client, attempt } = setup({
      optimizer: { deduplicateExactReads: false, coalescePkPointLookups: false },
    });
    const orm = withDrizzle(session, { schema: { books } });
    await Promise.all(
      [first, first, second].map((id) =>
        orm.db.select().from(books).where(eq(books.id, id)),
      ),
    );
    expect(orm.inspectPlan()).toEqual(session.inspectPlan());
    expect(attempt()?.operations).toHaveLength(3);
    expect(attempt()?.optimizations).toEqual([]);
    expect(client.executedSql[0]).not.toContain("_st_pk_rows");
  });

  it("counts loader callers separately from their SQL operations", async () => {
    const { session, db, attempt } = setup();
    const loader = async (ids: readonly string[]) => {
      const result = await db.query<{ id: string; title: string }>(
        "SELECT id,title FROM books WHERE id=ANY($1::uuid[])",
        [ids],
      );
      return new Map(result.rows.map((row) => [row.id, row.title]));
    };
    expect(
      await Promise.all(
        [first, second, first].map((id) => session.coalesce("books", id, loader)),
      ),
    ).toEqual(["A", "B", "A"]);
    expect(attempt()?.operations).toHaveLength(1);
    expect(session.inspectPlan().coalescedLookups).toBe(2);
  });

  it("identifies snapshot visibility and both guarded writes", async () => {
    const { session, db, attempt } = setup({
      batchIndependentWrites: true,
      allowPreWriteSnapshotReads: true,
    });
    session.addContextGuard("auth:member", guard);
    const id = generateUuidV7();
    const insert = "INSERT INTO books (id,title) VALUES ($1,$2)";
    const [before] = await Promise.all([
      db.query(get, [id]),
      db.query(insert, [id, "C"]),
      db.query(insert, [generateUuidV7(), "D"]),
    ]);
    expect(before.rows).toEqual([]);
    expect(attempt()).toMatchObject({
      source: "writes",
      status: "completed",
      operations: [
        { kind: "guard", label: "auth:member" },
        { kind: "write" },
        { kind: "write" },
        { kind: "snapshot" },
      ],
    });
    expect(attempt()?.explanation).toContain("RETURNING");
    expect((await requirePool().query(get, [id])).rows).toEqual([{ title: "C" }]);
  });

  it("reports the denied guard and named write of an explicit mutation", async () => {
    const { session, attempt } = setup();
    const outcome = await session.mutate({
      guards: { exists: pgSql`SELECT id FROM books WHERE id=${generateUuidV7()}` },
      steps: {
        remove: session.step.raw({
          unguarded: pgSql`DELETE FROM books WHERE id=${first} RETURNING id`,
          guarded: (predicate) =>
            pgSql`DELETE FROM books WHERE id=${first} AND ${pgSql.raw(predicate)} RETURNING id`,
        }),
      },
    });
    expect(outcome).toEqual({ ok: false, failedGuards: ["exists"] });
    expect(attempt()).toMatchObject({
      source: "mutation",
      status: "denied",
      failedGuards: ["exists"],
      operations: [
        { kind: "guard", label: "exists" },
        { kind: "write", label: "remove" },
      ],
    });
    expect((await requirePool().query(get, [first])).rows).toEqual([{ title: "A" }]);
  });

  it("counts one compiled dispatch across capture, duplicate steps and replay", async () => {
    const { session, db, attempt } = setup();
    session.addContextGuard("auth:member", guard);
    const result = await executeCompiledFusePlan(null, [session], {
      targetName: "twice",
      hasWrites: false,
      execute: async () => {
        await db.query(get, [first]);
        return db.query(get, [first]);
      },
    });
    expect(result.rows).toEqual([{ title: "A" }]);
    expect(attempt()).toMatchObject({
      source: "fused",
      status: "completed",
      operations: [
        { kind: "guard", label: "auth:member" },
        { kind: "read" },
        { kind: "read" },
      ],
      optimizations: [{ kind: "deduplication", operations: [1, 2] }],
    });
  });
});
