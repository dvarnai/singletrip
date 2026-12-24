import { UnfusableBarrierError } from "singletrip";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

async function choose(s: PgSingleTripSession, state: { active: boolean }) {
  "use singletrip";
  const active = state.active;
  const value = active ? 1 : 0;
  return s.db.query("UPDATE totals SET n=$1 RETURNING n", [value]);
}

async function count(s: PgSingleTripSession, { length }: { length: number }) {
  "use singletrip";
  return s.db.query("UPDATE totals SET n=$1 RETURNING n", [length]);
}

async function forward(s: PgSingleTripSession, input: { n: number }, enabled: boolean) {
  "use singletrip";
  const { n } = input;
  const fee = enabled ? 10 : 20;
  return s.db.query("UPDATE totals SET n=$1::integer+$2::integer RETURNING n", [n, fee]);
}

async function nestedChoice(s: PgSingleTripSession) {
  "use singletrip";
  const r = await s.db.query<{ active: boolean }>("SELECT false AS active");
  const [record] = r.rows;
  if (!record) {
    return null;
  }
  return /* @singletrip-replayable write */ choose(s, { active: record.active });
}

async function nestedCount(s: PgSingleTripSession) {
  "use singletrip";
  const r = await s.db.query("SELECT * FROM generate_series(1,3)");
  return /* @singletrip-replayable write */ count(s, r.rows);
}

async function nestedForward(s: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [data],
  } = await s.db.query<{ n: number }>("SELECT 5 AS n");
  if (!data) {
    return null;
  }
  return /* @singletrip-replayable write */ forward(s, data, true);
}

describe("Nested workflow inputs", () => {
  const { requirePool } = usePostgres(
    "CREATE TABLE totals(n integer); INSERT INTO totals VALUES(2)",
  );
  function request() {
    const client = new RecordingPgClient(requirePool());
    return { client, s: createPgSession({ client }) };
  }
  it.each([nestedChoice, nestedCount])(
    "rejects a placeholder input to %s before dispatch",
    async (workflow) => {
      const { client, s } = request();
      const initial = await requirePool().query("SELECT n FROM totals");
      await expect(workflow(s)).rejects.toThrow(UnfusableBarrierError);
      expect(client.queries).toHaveLength(0);
      expect(s.metrics().roundTripsUsed).toBe(0);
      expect((await requirePool().query("SELECT n FROM totals")).rows).toEqual(
        initial.rows,
      );
    },
  );

  it("allows downstream fields alongside unrelated concrete choices", async () => {
    const { client, s } = request();
    expect((await nestedForward(s))?.rows).toEqual([{ n: 15 }]);
    expect((await requirePool().query("SELECT n FROM totals")).rows).toEqual([{ n: 15 }]);
    expect(client.queries).toHaveLength(1);
    expect(s.metrics().roundTripsUsed).toBe(1);
  });

  it("still accepts concrete destructured inputs on an outermost call", async () => {
    const { client, s } = request();
    expect((await count(s, { length: 4 })).rows).toEqual([{ n: 4 }]);
    expect(client.queries).toHaveLength(1);
  });
});
