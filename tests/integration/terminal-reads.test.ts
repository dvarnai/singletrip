import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { describe, it, expect } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

async function profile(s: PgSingleTripSession, role: string) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ role: string; id: number }>(
    "SELECT $1::text AS role, 7::int AS id WHERE $1 <> 'missing'",
    [role],
  );
  if (!row) {
    return null;
  }
  if (row.role === "admin") {
    return s.db.query("SELECT name FROM staff WHERE id=$1", [row.id]);
  }
  return s.db.query("SELECT name FROM members WHERE id=$1", [row.id]);
}

async function duplicate(s: PgSingleTripSession, flag: boolean) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ enabled: boolean }>("SELECT $1::boolean AS enabled", [flag]);
  if (!row) {
    return null;
  }
  return row.enabled ? s.db.query("SELECT 1 AS n") : s.db.query("SELECT 1 AS n");
}

async function first(s: PgSingleTripSession) {
  "use singletrip";
  const {
    rows: [row],
  } = await s.db.query<{ enabled: boolean }>(
    "SELECT * FROM (VALUES (1,false),(2,true)) t(i,enabled) ORDER BY i",
  );
  if (!row) {
    return null;
  }
  if (row.enabled) {
    return s.db.query("SELECT 1 AS n");
  }
  return s.db.query("SELECT 2 AS n");
}

describe("Mutually exclusive SELECT paths", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE staff(id int primary key, name text);
    CREATE TABLE members(id int primary key, name text);
    INSERT INTO staff VALUES(7,'staff');
    INSERT INTO members VALUES(7,'member');
  `);
  it.each(["admin", "viewer", "missing"])(
    "uses a single gated dispatch for %s",
    async (role) => {
      const client = new RecordingPgClient(requirePool());
      const session = createPgSession({ client });
      const result = await profile(session, role);
      expect(result?.rows ?? null).toEqual(
        role === "missing" ? null : [{ name: role === "admin" ? "staff" : "member" }],
      );
      expect(client.queries).toHaveLength(1);
      expect(session.metrics().roundTripsUsed).toBe(1);
      expect(client.executedSql[0]).toContain('"_st_read_branch"');
    },
  );
  it.each([true, false])(
    "retains distinct replay positions for identical arms (%s)",
    async (flag) => {
      const client = new RecordingPgClient(requirePool());
      expect((await duplicate(createPgSession({ client }), flag))?.rows).toEqual([
        { n: 1 },
      ]);
      expect(client.queries).toHaveLength(1);
    },
  );
  it("tests the first row even if a later row matches", async () => {
    const client = new RecordingPgClient(requirePool());
    expect((await first(createPgSession({ client })))?.rows).toEqual([{ n: 2 }]);
    expect(client.queries).toHaveLength(1);
  });
});
