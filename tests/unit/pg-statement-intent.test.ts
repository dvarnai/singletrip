import { describe, expect, it, vi } from "vitest";
import {
  classifyPgStatement,
  createPgSession,
  injectPgWriteGuardPredicate,
  PgRawStepFactory,
  pgSql,
  PostgresConnector,
} from "../../src/connectors/pg/index.ts";
import { pgTextTypes } from "../../src/connectors/pg/pg-text-rows.ts";
import { PgTopLevelWrite } from "../../src/connectors/pg/pg-top-level-write.ts";
import { classifySqlIntent } from "../../src/core/sql-intent.ts";
import {
  InteractiveTransactionForbiddenError,
  UnsupportedCapabilityError,
} from "../../src/index.ts";

const topLevelWrite =
  "WITH changed AS (DELETE FROM jobs RETURNING id) SELECT id FROM changed";

describe("SQL statement intent", () => {
  it.each([
    "/* DELETE FROM t */ -- UPDATE t\nSELECT 1",
    "WITH jobs AS (SELECT * FROM work FOR UPDATE SKIP LOCKED) SELECT * FROM jobs",
    "WITH jobs AS (SELECT * FROM work) SELECT * FROM jobs FOR UPDATE NOWAIT",
    "WITH jobs AS (SELECT * FROM work FOR NO KEY UPDATE OF work) SELECT * FROM jobs",
    'WITH"jobs"AS(SELECT 1)SELECT * FROM "jobs"',
    "WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n<3) TABLE seq",
    `WITH "UPDATE" AS NOT MATERIALIZED (SELECT 'DELETE FROM y' AS "MERGE INTO x"),
      other AS MATERIALIZED (SELECT $body$) UPDATE ignored; ($body$ AS txt) SELECT * FROM other`,
    "WITH jobs AS (WITH queue AS (SELECT 1) SELECT * FROM queue) SELECT * FROM jobs",
  ])("recognizes a read in %s", (text) => {
    expect(classifySqlIntent(text)).toBe("read");
    expect(classifyPgStatement(text)).toBe("read");
  });

  it.each([
    "/* prefix */ INSERT INTO jobs(id) VALUES (1)",
    topLevelWrite,
    "(" + topLevelWrite + ")",
    "WITH changed AS (/* hint */ UPDATE jobs SET n=1) SELECT 1",
    "WITH initial AS (SELECT 1), changed AS (INSERT INTO jobs SELECT * FROM initial) SELECT 1",
    "WITH changed AS (WITH v AS (SELECT 1) UPDATE jobs SET n=1 RETURNING n) SELECT n FROM changed",
    "WITH source AS (SELECT 1) UPDATE jobs SET n=1",
    "WITH source AS (SELECT 1) MERGE INTO jobs USING source ON false WHEN MATCHED THEN DELETE",
  ])("recognizes a write in %s", (text) => {
    expect(classifySqlIntent(text)).toBe("write");
    expect(classifyPgStatement(text)).toBe("write");
  });

  it.each([
    "/* unsupported */",
    "WITH x AS (SELECT 1)",
    "WITH x AS (SELECT 1",
    "SELECT 1; DELETE FROM jobs",
  ])("keeps incomplete or multiple statements conservative in %s", (text) => {
    expect(classifySqlIntent(text)).toBe("unknown");
  });

  it("refuses unsupported and transaction-control shapes before dispatch", async () => {
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const session = createPgSession({ client: { query } });
    await expect(session.db.query("WITH x AS (SELECT 1)")).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    await expect(session.db.query("SELECT 1; DELETE FROM jobs")).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    await expect(session.db.query("/* trace */ BEGIN")).rejects.toBeInstanceOf(
      InteractiveTransactionForbiddenError,
    );
    await expect(session.db.query("BEGIN; SELECT 1")).rejects.toBeInstanceOf(
      InteractiveTransactionForbiddenError,
    );
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("forbids selecting the top-level write path for guarded or mixed low-level plans", async () => {
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const connector = new PostgresConnector({ query });
    const step = {
      name: "delete",
      kind: "delete" as const,
      unguardedQuery: { sql: topLevelWrite, params: [] },
      buildGuardedQuery: () => pgSql`SELECT 1`,
      driverOptions: { types: pgTextTypes, singletripTopLevel: new PgTopLevelWrite() },
      columnCastModes: [],
      hasReturning: true,
      decodeRows: (rows: readonly unknown[]) => rows,
    };
    const guard = { name: "deny", query: pgSql`SELECT 1 WHERE false` };
    await expect(
      connector.executeMutationPlan({ guards: [guard], steps: [step] }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    await expect(
      connector.executeMutationPlan({
        guards: [],
        steps: [step, { ...step, name: "second" }],
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    topLevelWrite,
    "WITH edited AS (DELETE FROM jobs RETURNING id) INSERT INTO archive SELECT id FROM edited",
    "MERGE INTO jobs USING input ON false WHEN MATCHED THEN DELETE",
  ])(
    "rejects a raw step that cannot be nested, including its guarded variant in %s",
    (sql) => {
      const raw = new PgRawStepFactory();
      const payload = { sql, params: [] };
      const step = raw.raw({ unguarded: payload });
      expect(() => step.toMutationStepSpec("write")).toThrow(UnsupportedCapabilityError);
      const guarded = raw
        .raw({
          unguarded: pgSql`DELETE FROM jobs`,
          guarded: () => payload,
        })
        .toMutationStepSpec("write");
      expect(() => guarded.buildGuardedQuery("false")).toThrow(
        UnsupportedCapabilityError,
      );
    },
  );

  it("refuses automatic guard injection for unsupported writes", () => {
    for (const sql of [
      "WITH target AS (SELECT 1) UPDATE jobs SET n=1",
      "MERGE INTO jobs USING input ON false WHEN MATCHED THEN DELETE",
      "INSERT INTO jobs TABLE archived",
    ]) {
      expect(() => injectPgWriteGuardPredicate(sql, "false")).toThrow(
        UnsupportedCapabilityError,
      );
    }
  });
});
