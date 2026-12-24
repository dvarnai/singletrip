import { executeCompiledFusePlan, fuseGuard, UnfusableBarrierError } from "singletrip";
import { transformSingleTripFused } from "singletrip/compiler";
import { createPgSession } from "singletrip/pg";
import { describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

function compile(body: string) {
  const source = `
    import type { PgSingleTripSession } from "singletrip/pg";
    async function apply(session: PgSingleTripSession) {
      "use singletrip";
      const { rows } = await session.db.query<{ active:boolean; n:number }>(
        "SELECT active, n FROM inputs ORDER BY n"
      );
      ${body}
    }
  `;
  return transformSingleTripFused(source, { fileName: "apply.ts" });
}

describe("Database-dependent control flow before dispatch", () => {
  it.each([
    `const value = rows[0].active ? rows[0].n : 20;
      return session.db.query("UPDATE tally SET n = $1 RETURNING n", [value]);`,
    `const sql = rows[0].active ? "UPDATE tally SET n = 1" : "DELETE FROM tally";
      return session.db.query(sql);`,
    `let count = 0;
      for (const row of rows) { count++; }
      return session.db.query("UPDATE tally SET n = $1 RETURNING n", [count]);`,
    `let count = 0;
      for (const row of rows) { if (row.active) count++; }
      return session.db.query("SELECT $1::integer AS n", [count]);`,
    `let value = 0;
      if (rows[0].active) { value = 1; }
      return session.db.query("SELECT $1::integer AS n", [value]);`,
  ])("rejects a placeholder-derived SQL decision in case %#", (source) => {
    expect(() => compile(source)).toThrow(UnfusableBarrierError);
  });
});

describe("Compiled plan runtime backstops", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE inputs (active boolean NOT NULL, n integer NOT NULL);
    INSERT INTO inputs VALUES(false, 2), (true, 5);
    CREATE TABLE tally (n integer);
    INSERT INTO tally VALUES(0);
    CREATE TABLE divisors (n integer NOT NULL);
    INSERT INTO divisors VALUES(0);
  `);

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    return { client, session, db: session.db };
  }

  it.each([true, false])(
    "preserves first-row identity and terminal arm when active=%s",
    async (active) => {
      const { client, session, db } = request();
      const run = await executeCompiledFusePlan(null, [session], {
        targetName: "read",
        hasWrites: false,
        execute: async (_this, _args, helper) => {
          const sql = "SELECT n, active FROM inputs ORDER BY active = $1 DESC";
          const { rows } = await db.query<{ active: boolean; n: number }>(sql, [active]);
          const [row] = rows;
          const answer = await db.query(sql, [active]);
          return helper.branch(
            () => fuseGuard.compare(row?.active, "=", true),
            () => row?.active === true,
            () => db.query("SELECT $1::integer AS value", [row?.n]),
            () =>
              db.query("SELECT $1::integer AS value WHERE false", [answer.rows[0]?.n]),
          );
        },
      });
      expect(run.rows).toEqual(active ? [{ value: 5 }] : []);
      expect(client.queries).toHaveLength(1);
      expect(session.metrics().roundTripsUsed).toBe(1);
    },
  );

  it("does not execute an unselected read that would divide by zero", async () => {
    const { client, session, db } = request();
    const result = await executeCompiledFusePlan(null, [session], {
      targetName: "unselected",
      hasWrites: false,
      execute: async (_this, _args, helper) => {
        const { rows } = await db.query("SELECT n FROM divisors");
        return helper.branch(
          () => fuseGuard.compare(rows[0]?.n, ">", 0),
          () => Number(rows[0]?.n) > 0,
          () => db.query("SELECT 1 / n FROM divisors"),
          () => db.query("SELECT 0 AS result"),
        );
      },
    });
    expect(result.rows).toEqual([{ result: 0 }]);
    expect(client.queries).toHaveLength(1);
  });

  it("fails closed when replay selects a different path", async () => {
    const { client, session, db } = request();
    const run = executeCompiledFusePlan(null, [session], {
      targetName: "mismatch",
      hasWrites: false,
      execute: (_this, _args, helper) =>
        helper.branch(
          () => fuseGuard.isTrue(true),
          () => false,
          () => db.query("SELECT 1 AS chosen"),
          () => db.query("SELECT 2 AS chosen"),
        ),
    });
    await expect(run).rejects.toThrow(/disagree/u);
    expect(client.queries).toHaveLength(1);
  });

  it.each([
    "SELECT pg_sleep(0)",
    'SELECT "random"()',
    "SELECT * FROM inputs FOR NO KEY UPDATE",
    "SELECT * FROM inputs FOR KEY SHARE",
    "SELECT CURRENT_TIMESTAMP",
    "SELECT n INTO another FROM inputs",
    "WITH input AS (SELECT n FROM inputs) SELECT * FROM input",
    "UPDATE tally SET n = 1 RETURNING n",
  ])("rejects unsupported arm %s before either arm executes", async (unsafe) => {
    const { client, session, db } = request();
    const run = executeCompiledFusePlan(null, [session], {
      targetName: "unsupported",
      hasWrites: false,
      execute: (_this, _args, helper) =>
        helper.branch(
          () => fuseGuard.isTrue(true),
          () => true,
          () => db.query("SELECT 1"),
          () => db.query(unsafe),
        ),
    });
    await expect(run).rejects.toThrow(UnfusableBarrierError);
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
  });

  it("keeps bigint strings distinct from numbers in scalar choices", async () => {
    const { client, session, db } = request();
    const result = await executeCompiledFusePlan(null, [session], {
      targetName: "countChoice",
      hasWrites: false,
      execute: async (_this, _args, helper) => {
        const { rows } = await db.query("SELECT count(*) AS n FROM inputs");
        const n = rows[0]?.n;
        const label = helper.isCapturing
          ? helper.choose(fuseGuard.compare(n, "=", 2), "number", "string")
          : n === 2
            ? "number"
            : "string";
        return db.query("SELECT $1::text AS label", [label]);
      },
    });
    expect(result.rows).toEqual([{ label: "string" }]);
    expect(client.queries).toHaveLength(1);
  });

  it("aborts arithmetic on string-decoded values without persisting an update", async () => {
    const { client, session, db } = request();
    const original = await requirePool().query("SELECT n FROM tally");
    const run = executeCompiledFusePlan(null, [session], {
      targetName: "nonnumeric",
      hasWrites: true,
      execute: async (_this, _args, helper) => {
        const { rows } = await db.query("SELECT count(*) AS n FROM inputs");
        const amount = helper.arithmetic("+", rows[0]?.n, 2);
        return db.query("UPDATE tally SET n = $1 RETURNING n", [amount]);
      },
    });
    await expect(run).rejects.toThrow(/Unsupported numeric field/u);
    expect((await requirePool().query("SELECT n FROM tally")).rows).toEqual(
      original.rows,
    );
    expect(client.queries).toHaveLength(1);
  });

  it("uses the first row for a scalar choice and the complete row set for arithmetic", async () => {
    const { client, session, db } = request();
    const result = await executeCompiledFusePlan(null, [session], {
      targetName: "calculate",
      hasWrites: true,
      execute: async (_this, _args, helper) => {
        const { rows } = await db.query<{ active: boolean; n: number }>(
          "SELECT active, n FROM inputs ORDER BY n",
        );
        const [row] = rows;
        if (!row) {
          throw new Error("Missing first row");
        }
        const amount = helper.isCapturing
          ? helper.arithmetic("+", helper.count(rows), helper.arithmetic("*", row.n, 2))
          : rows.length + row.n * 2;
        const bonus = helper.isCapturing
          ? helper.choose(fuseGuard.isTrue(row.active), 1, 0)
          : row.active
            ? 1
            : 0;
        return db.query("UPDATE tally SET n = $1 + $2 RETURNING n", [amount, bonus]);
      },
    });
    expect(result.rows).toEqual([{ n: 6 }]);
    expect((await requirePool().query("SELECT n FROM tally")).rows).toEqual(result.rows);
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });
});
