import { RoundTripBudgetExceededError, UnsupportedCapabilityError } from "singletrip";
import { transformSingleTripFused } from "singletrip/compiler";
import { createPgSession, pgProcedure, pgSql, classifyPgStatement } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, it, expect } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

async function hidden(s: PgSingleTripSession, text: string) {
  "use singletrip";
  return s.db.query(text, [3, 0]);
}

const options = { schema: "public", name: "advance_total", values: [3, 0] };
const call = pgProcedure(options);

describe("Explicit standalone server-side procedures", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE totals(n integer NOT NULL);
    INSERT INTO totals VALUES(2);
    CREATE PROCEDURE public.advance_total(steps integer, INOUT result integer)
    LANGUAGE plpgsql AS $$
    BEGIN
      FOR i IN 1..steps LOOP
        UPDATE totals SET n=n+1;
        SELECT n INTO result FROM totals;
        IF result >= 5 THEN EXIT; END IF;
      END LOOP;
    END;
    $$;
  `);
  beforeEach(async () => {
    await requirePool().query("UPDATE totals SET n=2");
  });
  function make() {
    const client = new RecordingPgClient(requirePool());
    return { client, s: createPgSession({ client }) };
  }

  it("runs a procedural loop with read-after-write in a single charged dispatch", async () => {
    const { client, s } = make();
    expect(classifyPgStatement(call.text)).toBe("write");
    const result = await s.db.query(call);
    expect(result).toMatchObject({ command: "CALL", rows: [{ result: 5 }] });
    expect(client.queries).toEqual([
      { text: 'CALL "public"."advance_total"($1, $2)', values: [3, 0] },
    ]);
    expect(s.metrics().roundTripsUsed).toBe(1);
    expect(s.metrics().history[0]?.kind).toBe("mutation-plan");
    await expect(s.db.query(call)).rejects.toBeInstanceOf(RoundTripBudgetExceededError);
    expect(client.queries).toHaveLength(1);
    expect((await requirePool().query("SELECT n FROM totals")).rows).toEqual([{ n: 5 }]);
  });

  it("keeps procedures off the ORM pool facade", async () => {
    const { client, s } = make();
    const pool = s.db.asPgPool();
    await expect(pool.query(call)).rejects.toThrow("direct session");
    const lease = await pool.connect();
    try {
      await expect(lease.query(call)).rejects.toThrow("direct session");
    } finally {
      lease.release();
    }
    expect(client.queries).toHaveLength(0);
    expect(s.metrics().roundTripsUsed).toBe(0);
  });

  it("rejects CALL with pending guards or during dynamic capture before dispatch", async () => {
    const { client, s } = make();
    s.addContextGuard("deny", pgSql`SELECT 1 WHERE FALSE`);
    await expect(s.db.query(call)).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    await expect(hidden(s, call.text)).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(client.queries).toHaveLength(0);
    expect(s.metrics().roundTripsUsed).toBe(0);
    expect((await requirePool().query("SELECT n FROM totals")).rows).toEqual([{ n: 2 }]);
  });

  it("forbids CALL inside mutation steps and guarded read callbacks", async () => {
    const { client, s } = make();
    await expect(
      s.mutate({
        steps: { exec: s.step.raw({ unguarded: pgSql`CALL public.advance_total(3,0)` }) },
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    await expect(
      s.readWithGuards({ deny: pgSql`SELECT 1 WHERE FALSE` }, () => s.db.query(call)),
    ).rejects.toThrow("guarded read callback");
    expect(client.executedSql).toEqual(["SELECT 1 WHERE FALSE"]);
    expect((await requirePool().query("SELECT n FROM totals")).rows).toEqual([{ n: 2 }]);
  });

  it.each(['"/* trace */ CALL p()"', 'pgProcedure({schema:"public",name:"p"})'])(
    "stops a visible procedure at compile time for %s",
    (arg) => {
      expect(() =>
        transformSingleTripFused(
          'import {pgProcedure} from "singletrip/pg"; async function f(s:import("singletrip/pg").PgSingleTripSession){"use singletrip";return s.db.query(' +
            arg +
            ");}",
        ),
      ).toThrow(/standalone/u);
    },
  );

  it("quotes both names and never interpolates arguments", () => {
    expect(
      pgProcedure({ schema: "app.test", name: 'say"hello', values: ["O'Reilly"] }),
    ).toEqual({ text: 'CALL "app.test"."say""hello"($1)', values: ["O'Reilly"] });
    expect(pgProcedure({ schema: "public", name: "no_arg" }).text).toBe(
      'CALL "public"."no_arg"()',
    );
    expect(() => pgProcedure({ ...options, name: "" })).toThrow();
    expect(() => pgProcedure({ ...options, name: "X".repeat(64) })).toThrow();
    expect(() =>
      pgProcedure({ ...options, values: Array.from({ length: 101 }, () => 1) }),
    ).toThrow();
  });
});
