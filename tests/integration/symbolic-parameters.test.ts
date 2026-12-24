import { UnfusableBarrierError } from "singletrip";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

async function nestedJson(s: PgSingleTripSession) {
  "use singletrip";
  const result = await s.db.query<{ n: number }>("SELECT 2 AS n");
  const payload = { n: result.rows[0]?.n };
  return s.db.query("INSERT INTO audit (payload) VALUES ($1::jsonb)", [payload]);
}

async function nestedArray(s: PgSingleTripSession) {
  "use singletrip";
  const result = await s.db.query<{ n: number }>("SELECT 2 AS n");
  return s.db.query("INSERT INTO audit (payload) VALUES (to_jsonb($1::text[]))", [
    [result.rows[0]?.n],
  ]);
}

async function directField(s: PgSingleTripSession) {
  "use singletrip";
  const result = await s.db.query<{ n: number }>("SELECT 2 AS n");
  const payload = { n: result.rows[0]?.n };
  return s.db.query(
    "INSERT INTO audit (payload) VALUES (jsonb_build_object('n', $1::integer)) RETURNING payload",
    [payload.n],
  );
}

describe("Parameter serialization during capture", () => {
  const { requirePool } = usePostgres("CREATE TABLE audit(payload jsonb)");
  beforeEach(async () => {
    await requirePool().query("TRUNCATE audit");
  });

  for (const run of [nestedJson, nestedArray]) {
    it("blocks " + run.name + " before sending a query", async () => {
      const client = new RecordingPgClient(requirePool());
      const session = createPgSession({ client });
      await expect(run(session)).rejects.toThrow(UnfusableBarrierError);
      expect(client.queries).toHaveLength(0);
      expect(session.metrics().roundTripsUsed).toBe(0);
      expect((await requirePool().query("SELECT payload FROM audit")).rows).toEqual([]);
    });
  }

  it("stores JSON built in SQL from a directly bound column", async () => {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const result = await directField(session);
    const expected = [{ payload: { n: 2 } }];
    expect(result.rows).toEqual(expected);
    expect((await requirePool().query("SELECT payload FROM audit")).rows).toEqual(
      expected,
    );
    expect(client.queries).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });
});
