import { and, eq, sql } from "drizzle-orm";
import { boolean, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import type { PgDriverClient } from "../../src/connectors/pg/index.ts";
import { fused, generateUuidV7 } from "singletrip";
import type { FuseComparisonOperator } from "../../src/index.ts";
import { createDrizzlePgSession, withDrizzle } from "../../src/orm/drizzle/index.ts";
import type { DrizzlePgSession } from "singletrip/drizzle";
import { compareOptimizerPass } from "../fixtures/compare-optimizer-pass.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const firstId = generateUuidV7();
const secondId = generateUuidV7();
const nullLabelId = generateUuidV7();
const absentId = generateUuidV7();
const groupId = generateUuidV7();
const otherGroupId = generateUuidV7();

const samples = pgTable("samples", {
  id: uuid("id").primaryKey(),
  groupId: uuid("group_id").notNull(),
  score: integer("score").notNull(),
  label: text("label"),
  enabled: boolean("enabled").notNull(),
  visits: integer("visits").notNull(),
});
const observations = pgTable("observations", {
  sampleId: uuid("sample_id").notNull(),
  hits: integer("hits").notNull(),
});

class ObservationService {
  @fused
  public async increment(session: DrizzlePgSession, id: string, group: string) {
    const [sample] = await session.db
      .select({ id: samples.id })
      .from(samples)
      .where(and(eq(samples.groupId, group), eq(samples.id, id)));
    if (!sample) {
      return null;
    }
    const before = await session.db
      .select({ hits: observations.hits })
      .from(observations)
      .where(eq(observations.sampleId, sample.id));
    const after = await session.db
      .update(observations)
      .set({ hits: sql`${observations.hits} + 1` })
      .where(eq(observations.sampleId, sample.id))
      .returning({ hits: observations.hits });
    return { before, after };
  }

  @fused
  public async visit(
    session: DrizzlePgSession,
    id: string,
    operator: FuseComparisonOperator,
    threshold: number,
  ) {
    const [sample] = await session.db.select().from(samples).where(eq(samples.id, id));
    if (!sample) {
      return "missing";
    }
    if (
      (operator === "=" && sample.score === threshold) ||
      (operator === "<>" && sample.score !== threshold) ||
      (operator === "<" && sample.score < threshold) ||
      (operator === "<=" && sample.score <= threshold) ||
      (operator === ">" && sample.score > threshold) ||
      (operator === ">=" && sample.score >= threshold)
    ) {
      return "blocked";
    }
    const [changed] = await session.db
      .update(samples)
      .set({ visits: sql`${samples.visits} + 1` })
      .where(eq(samples.id, sample.id))
      .returning({ visits: samples.visits });
    return changed?.visits;
  }

  @fused
  public async visitMatching(
    session: DrizzlePgSession,
    id: string,
    scores: readonly number[],
  ) {
    const [sample] = await session.db.select().from(samples).where(eq(samples.id, id));
    if (
      !sample ||
      !sample.enabled ||
      sample.label === null ||
      !(/* @singletrip-replayable */ scores.includes(sample.score))
    ) {
      return false;
    }
    const updated = await session.db
      .update(samples)
      .set({ visits: 1 })
      .where(eq(samples.id, sample.id))
      .returning({ id: samples.id });
    return updated.length === 1;
  }
}

describe("Optimizer equivalence and compiled guards on PostgreSQL 16", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE samples (
      id uuid PRIMARY KEY, group_id uuid NOT NULL, score integer NOT NULL,
      label text, enabled boolean NOT NULL, visits integer NOT NULL DEFAULT 0,
      UNIQUE (group_id, id)
    );
    CREATE TABLE observations (
      group_id uuid NOT NULL, sample_id uuid PRIMARY KEY, hits integer NOT NULL,
      FOREIGN KEY (group_id, sample_id) REFERENCES samples (group_id, id)
    );
  `);
  const service = new ObservationService();
  async function reset() {
    const db = requirePool();
    await db.query("TRUNCATE observations, samples");
    await db.query(
      `INSERT INTO samples (id, group_id, score, label, enabled)
       VALUES ($1, $2, 2, 'two', true), ($3, $4, 3, 'three', false),
              ($5, $2, 4, NULL, true)`,
      [firstId, groupId, secondId, otherGroupId, nullLabelId],
    );
    await db.query("INSERT INTO observations SELECT group_id, id, score FROM samples");
  }

  async function snapshot() {
    const db = requirePool();
    const records = await db.query("SELECT * FROM samples ORDER BY id");
    const counters = await db.query("SELECT * FROM observations ORDER BY sample_id");
    return { records: records.rows, counters: counters.rows };
  }

  it("matches ordinary queries when merging aliases and array projections", async () => {
    const load = async (client: PgDriverClient) => {
      const results = await Promise.all([
        client.query({
          text: "SELECT id, label FROM samples WHERE id = $1",
          values: [firstId],
        }),
        client.query({
          text: "SELECT label AS caption, id FROM samples WHERE id = $1",
          values: [firstId],
          rowMode: "array",
        }),
      ]);
      return results.map((result) => result.rows);
    };
    const comparison = await compareOptimizerPass(requirePool(), {
      reset,
      snapshot,
      pass: "deduplicateExactReads",
      ordinaryCalls: 2,
      ordinary: load,
      batched: (session) => load(session.db),
    });
    expect(comparison.disabled.metrics.deduplicatedStatements).toBe(0);
    expect(comparison.enabled.metrics.deduplicatedStatements).toBe(1);
  });

  it.each([
    ["an eligible record", firstId],
    ["an ineligible record", secondId],
    ["a missing record", absentId],
  ] as const)(
    "matches separate guard and projected read for %s",
    async (_description, id) => {
      const guard = "SELECT 1 FROM samples WHERE id = $1 AND score = $2";
      const read = "SELECT id, score AS points FROM samples WHERE id = $1";
      const comparison = await compareOptimizerPass(requirePool(), {
        reset,
        snapshot,
        pass: "reusePkReadsForGuards",
        ordinaryCalls: 2,
        ordinary: async (client) => {
          const check = await client.query({ text: guard, values: [id, 2] });
          const result = await client.query({ text: read, values: [id] });
          return check.rows.length > 0
            ? { ok: true, data: result.rows }
            : { ok: false, failedGuards: ["eligible"] };
        },
        batched: (session) =>
          session.readWithGuards(
            { eligible: { sql: guard, params: [id, 2] } },
            async () => (await session.db.query(read, [id])).rows,
          ),
      });
      expect(comparison.disabled.sql).not.toContain("_st_shared_r");
      expect(comparison.disabled.sql).toContain('"_st_rows" AS MATERIALIZED');
      expect(comparison.enabled.sql).toContain("_st_shared_r");
      expect(comparison.enabled.sql).not.toContain('"_st_rows"');
      expect(comparison.enabled.sql).toContain('LEFT JOIN "_st_shared_r1" m ON false');
      expect(comparison.enabled.sql).toContain('FROM "_st_shared_r1" r');
      expect(comparison.enabled.sql).toContain("string_agg(ROW(");
    },
  );

  it("matches separate primary key reads with null and missing results", async () => {
    const load = async (client: PgDriverClient) => {
      const results = await Promise.all([
        client.query({
          text: "SELECT score FROM samples WHERE id = $1",
          values: [firstId],
        }),
        client.query({
          text: "SELECT label FROM samples WHERE id = $1",
          values: [nullLabelId],
        }),
        client.query({
          text: "SELECT id, label FROM samples WHERE id = $1",
          values: [absentId],
        }),
      ]);
      return results.map((result) => result.rows);
    };
    const comparison = await compareOptimizerPass(requirePool(), {
      reset,
      snapshot,
      pass: "coalescePkPointLookups",
      ordinaryCalls: 3,
      ordinary: load,
      batched: (session) => load(session.db),
    });
    expect(comparison.disabled.metrics.deduplicatedStatements).toBe(0);
    expect(comparison.enabled.metrics.deduplicatedStatements).toBe(2);
    expect(comparison.enabled.sql).toContain("= ANY($1)");
  });

  it("propagates composite keys only to reads and preserves the original write effects", async () => {
    const comparison = await compareOptimizerPass(requirePool(), {
      reset,
      snapshot,
      pass: "propagateCompositeKeyPredicates",
      ordinaryCalls: 3,
      ordinary: async (client) => {
        const sample = await client.query({
          text: "SELECT id FROM samples WHERE group_id = $1 AND id = $2",
          values: [groupId, firstId],
          rowMode: "array",
        });
        expect(sample.rows).toStrictEqual([[firstId]]);
        const before = await client.query({
          text: "SELECT hits FROM observations WHERE sample_id = $1",
          values: [firstId],
        });
        const after = await client.query({
          text: "UPDATE observations SET hits = hits + 1 WHERE sample_id = $1 RETURNING hits",
          values: [firstId],
        });
        return { before: before.rows, after: after.rows };
      },
      batched: (session) => service.increment(withDrizzle(session), firstId, groupId),
    });
    expect(comparison.disabled.sql).not.toContain('"observations"."group_id" =');
    expect(comparison.enabled.sql.match(/"observations"\."group_id" =/gu)).toHaveLength(
      1,
    );
    expect(comparison.enabled.sql).toMatch(
      /from "observations" where "observations"\."sample_id" = [^;]*? AND "observations"\."group_id" = \$\d+/iu,
    );
    expect(
      comparison.enabled.sql.slice(
        comparison.enabled.sql.search(/update "observations"/iu),
      ),
    ).not.toContain('"observations"."group_id" =');
  });

  async function checkGuard(
    invoke: (session: DrizzlePgSession) => Promise<unknown>,
    expected: unknown,
    visits: number,
  ) {
    const client = new RecordingPgClient(requirePool());
    const session = createDrizzlePgSession({ client });
    expect(await invoke(session)).toBe(expected);
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(client.queries).toHaveLength(1);
    expect(client.queries[0]?.text).toContain("_st_guard_summary");
    const persisted = await requirePool().query(
      "SELECT id, visits FROM samples ORDER BY score",
    );
    expect(persisted.rows).toStrictEqual([
      { id: firstId, visits },
      { id: secondId, visits: 0 },
      { id: nullLabelId, visits: 0 },
    ]);
  }

  // The stored score is two. Each row lists rejection for thresholds one, two, three.
  const comparisons = [
    ["=", [false, true, false]],
    ["<>", [true, false, true]],
    ["<", [false, false, true]],
    ["<=", [false, true, true]],
    [">", [true, false, false]],
    [">=", [true, true, false]],
  ] as const;
  for (const [operator, blocked] of comparisons) {
    it.each([1, 2, 3])(
      `compiles score ${operator} %i and gates the write`,
      async (threshold) => {
        await reset();
        const deny = blocked[threshold - 1];
        await checkGuard(
          (session) => service.visit(session, firstId, operator, threshold),
          deny ? "blocked" : 1,
          deny ? 0 : 1,
        );
      },
    );
  }

  it.each([
    ["matching", firstId, [2, 3], true],
    ["nonmatching", firstId, [3], false],
    ["empty set", firstId, [], false],
    ["missing", absentId, [2, 3], false],
    ["disabled", secondId, [2, 3], false],
    ["null label", nullLabelId, [4], false],
  ] as const)(
    "checks compound guard with %s candidate",
    async (_label, id, scores, pass) => {
      await reset();
      await checkGuard(
        (session) => service.visitMatching(session, id, scores),
        pass,
        pass ? 1 : 0,
      );
    },
  );
});
