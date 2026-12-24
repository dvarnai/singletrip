import { generateUuidV7, GuardRejectedError } from "singletrip";
import { createPgSession, pgBulkInsert, pgSql } from "singletrip/pg";
import type { PgBulkInsertOptions, PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const columns = ["id", "label", "n", "active"] as const;
const first = [generateUuidV7(), "a'b", 7, false] as const;
const second = [generateUuidV7(), null, 8, true] as const;
const rows = [first, second] as const;
const expected = rows.map(([id, label, n, active]) => ({ id, label, n, active }));

async function insertWhenEnabled(
  s: PgSingleTripSession,
  enabled: boolean,
  input: PgBulkInsertOptions["rows"],
) {
  "use singletrip";
  if (enabled) {
    return s.db.query(
      pgBulkInsert({
        schema: "public",
        table: "events",
        columns,
        rows: input,
        returning: columns,
      }),
    );
  }
  return null;
}

describe("Explicit bulk INSERT in PostgreSQL", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE events (
      id uuid PRIMARY KEY,
      label text,
      n integer NOT NULL,
      active boolean NOT NULL
    );
  `);

  beforeEach(async () => {
    await requirePool().query("TRUNCATE events");
  });

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    function verify(trips: number) {
      expect(client.queries).toHaveLength(trips);
      expect(session.metrics().roundTripsUsed).toBe(trips);
      if (trips) {
        expect(client.executedSql[0]?.match(/INSERT INTO/gu)).toHaveLength(1);
      }
    }
    return { client, session, verify };
  }

  async function stored() {
    return (
      await requirePool().query<(typeof expected)[number]>(
        "SELECT * FROM events ORDER BY n",
      )
    ).rows;
  }

  it("executes a single bound insert without returning rows", async () => {
    const { client, session, verify } = request();
    const result = await session.db.query(
      pgBulkInsert({ table: "events", columns, rows }),
    );
    expect(result.command).toBe("INSERT");
    expect(result.rows).toEqual([]);
    expect(client.queries[0]?.values).toEqual([...first, ...second]);
    expect(await stored()).toEqual(expected);
    verify(1);
  });

  it("executes the enabled input branch once and returns the inserted rows", async () => {
    const { session, verify } = request();
    const changed = await insertWhenEnabled(session, true, rows);
    expect(changed?.rows).toEqual(expected);
    expect(changed?.rowCount).toBe(2);
    expect(await stored()).toEqual(expected);
    verify(1);
  });

  it("does not construct or dispatch the disabled insert", async () => {
    const { session, verify } = request();
    await expect(insertWhenEnabled(session, false, [])).resolves.toBeNull();
    expect(await stored()).toEqual([]);
    verify(0);
  });

  it("rolls back the complete statement on a later key conflict", async () => {
    const { session, verify } = request();
    await expect(
      insertWhenEnabled(session, true, [first, second, first]),
    ).rejects.toMatchObject({ code: "23505" });
    expect(await stored()).toEqual([]);
    verify(1);
  });

  it.each([false, true])(
    "applies the same context guard to every row when allowed=%s",
    async (allowed) => {
      const { session, verify } = request();
      session.addContextGuard("admission", pgSql`SELECT 1 WHERE ${allowed}::boolean`);
      const result = insertWhenEnabled(session, true, rows);
      if (allowed) {
        expect((await result)?.rows).toEqual(expected);
      } else {
        await expect(result).rejects.toThrow(GuardRejectedError);
      }
      expect(await stored()).toEqual(allowed ? expected : []);
      verify(1);
    },
  );
});
