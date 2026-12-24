import type { PgSingleTripSession } from "singletrip/pg";
import { createPgSession } from "singletrip/pg";
import { beforeEach, describe, it, expect } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

async function choices(s: PgSingleTripSession, state: string) {
  "use singletrip";
  const {
    rows: [account],
  } = await s.db.query<{ state: string }>("SELECT $1::text AS state", [state]);
  if (!account) {
    return null;
  }
  const amount = account.state === "closed" ? 0 : 1;
  return s.db.query("SELECT $1::integer AS value, $2::text AS label", [
    amount,
    account.state === "closed" ? "no" : "yes",
  ]);
}

async function counts(s: PgSingleTripSession, n: number) {
  "use singletrip";
  const r = await s.db.query("SELECT i FROM generate_series(1,$1::integer) AS i", [n]);
  const rows = r.rows;
  const { length } = rows;
  const twice = length * 2;
  return s.db.query(
    "SELECT $1::integer AS n, $2::integer AS twice, $3::integer AS plus",
    [r.rowCount, twice, rows.length + 1],
  );
}

async function bump(s: PgSingleTripSession, state: string) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ state: string; n: number }>(
    "SELECT $1::text AS state, 8::int AS n",
    [state],
  );
  if (!row) {
    return null;
  }
  const fee = row.state === "closed" ? 0 : 2;
  return s.db.query("UPDATE totals SET n=$1::integer RETURNING n", [(row.n - 1) * fee]);
}

describe("Scalar expressions used as bound raw parameters", () => {
  const { requirePool } = usePostgres(
    "CREATE TABLE totals(n int); INSERT INTO totals VALUES(0)",
  );
  beforeEach(async () => {
    await requirePool().query("UPDATE totals SET n=0");
  });
  function make() {
    const client = new RecordingPgClient(requirePool());
    return { client, s: createPgSession({ client }) };
  }

  it.each(["open", "closed"])("uses a database decision for %s", async (state) => {
    const { client, s } = make();
    const result = await choices(s, state);
    expect(result?.rows).toEqual([
      state === "closed" ? { value: 0, label: "no" } : { value: 1, label: "yes" },
    ]);
    expect(client.queries).toHaveLength(1);
    expect(client.executedSql[0]).toContain("CASE WHEN");
  });
  it.each([0, 1, 3, 7])("counts %i real rows", async (n) => {
    const { client, s } = make();
    expect((await counts(s, n)).rows).toEqual([{ n, twice: n * 2, plus: n + 1 }]);
    expect(client.queries).toHaveLength(1);
  });
  it.each(["open", "closed"])("persists one computed value for %s", async (state) => {
    const { client, s } = make();
    const actual = await bump(s, state);
    const expected = [{ n: state === "closed" ? 0 : 14 }];
    expect(actual?.rows).toEqual(expected);
    expect((await requirePool().query("SELECT n FROM totals")).rows).toEqual(expected);
    expect(client.queries).toHaveLength(1);
    expect(s.metrics().roundTripsUsed).toBe(1);
  });
});
