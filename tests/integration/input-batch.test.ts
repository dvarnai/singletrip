import { describe, expect, it } from "vitest";
import { UnfusableBarrierError } from "singletrip";
import { createPgSession } from "singletrip/pg";
import type { PgQueryResult, PgSingleTripSession } from "singletrip/pg";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

async function parallel(s: PgSingleTripSession, ids: readonly number[]) {
  "use singletrip";
  return Promise.all(
    ids.map((id) =>
      s.db.query<{ value: number }>("SELECT value FROM items WHERE value = $1", [id]),
    ),
  );
}

async function append(s: PgSingleTripSession, ids: readonly number[]) {
  "use singletrip";
  const results: PgQueryResult<{ value: number }>[] = [];
  for (const id of ids) {
    results.push(
      await s.db.query<{ value: number }>("SELECT value FROM items WHERE value = $1", [
        id,
      ]),
    );
  }
  return results;
}

async function discard(s: PgSingleTripSession) {
  "use singletrip";
  for (const id of [1, 2]) {
    await s.db.query("SELECT value FROM items WHERE value = $1", [id]);
  }
}

async function projected(s: PgSingleTripSession, ids: readonly number[]) {
  "use singletrip";
  const output: ({ value: number } | undefined)[] = [];
  for (const id of ids) {
    const result = await s.db.query<{ value: number }>(
      "SELECT value FROM items WHERE value = $1",
      [id],
    );
    output.push(result.rows[0]);
  }
  return output;
}

class Directory {
  public constructor(private readonly session: PgSingleTripSession) {}

  public async find(id: number) {
    const result = await this.session.db.query<{ value: number }>(
      "SELECT value FROM items WHERE value = $1",
      [id],
    );
    return result.rows[0];
  }
}

async function lookup(repo: Directory, keys: readonly number[]) {
  "use singletrip";
  return Promise.all(keys.map((id) => repo.find(id)));
}

async function nested(s: PgSingleTripSession) {
  "use singletrip";
  return /* @singletrip-replayable */ parallel(s, [1, 2]);
}

describe("Independent input batches", () => {
  const { requirePool } = usePostgres(
    "CREATE TABLE items(value integer UNIQUE); INSERT INTO items VALUES(1),(2);",
  );

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const verify = (count: number) => {
      expect(client.queries).toHaveLength(count);
      expect(session.metrics().roundTripsUsed).toBe(count);
      if (count) {
        expect(client.executedSql[0]).toContain("/* singletrip:fuse");
      }
    };
    return { client, session, verify };
  }

  for (const run of [parallel, append]) {
    it("preserves duplicates, missing rows and input order for " + run.name, async () => {
      const { client, session, verify } = request();
      const ids = [2, 99, 1, 2];
      const send = client.query.bind(client);
      client.query = (config) => {
        ids.splice(0, ids.length, 1);
        return send(config);
      };
      const results = await run(session, ids);
      expect(results.map((r) => r.rows)).toEqual([
        [{ value: 2 }],
        [],
        [{ value: 1 }],
        [{ value: 2 }],
      ]);
      expect(ids).toEqual([1]);
      verify(1);
    });

    it("skips the database for empty " + run.name + " batches", async () => {
      const { session, verify } = request();
      expect(await run(session, [])).toEqual([]);
      verify(0);
    });

    it("enforces the cap before deduplication for " + run.name, async () => {
      const full = request();
      expect(
        await run(
          full.session,
          Array.from({ length: 100 }, () => 1),
        ),
      ).toHaveLength(100);
      full.verify(1);
      const tooMany = request();
      await expect(
        run(
          tooMany.session,
          Array.from({ length: 101 }, () => 1),
        ),
      ).rejects.toThrow(/at most 100/u);
      tooMany.verify(0);
    });
  }

  it("rejects sparse arrays and accessors without executing getters or sending SQL", async () => {
    let read = false;
    const accessor = [1];
    Object.defineProperty(accessor, "0", {
      get() {
        read = true;
        return 2;
      },
    });
    for (const ids of [accessor, new Array<number>(3), [Number.NaN]]) {
      const { session, verify } = request();
      await expect(parallel(session, ids)).rejects.toThrow(UnfusableBarrierError);
      verify(0);
    }
    expect(read).toBe(false);
  });

  it("captures a visible repository's single read and a loop with discarded results", async () => {
    const repo = request();
    expect(await lookup(new Directory(repo.session), [2, 3, 1])).toEqual([
      { value: 2 },
      undefined,
      { value: 1 },
    ]);
    repo.verify(1);
    const loop = request();
    await discard(loop.session);
    loop.verify(1);
  });

  it("prevents a nested batch from capturing symbolic arguments", async () => {
    const { session, verify } = request();
    await expect(nested(session)).rejects.toThrow(UnfusableBarrierError);
    verify(0);
  });

  it("appends the first row or undefined to a fresh local array", async () => {
    const { session, verify } = request();
    expect(await projected(session, [2, 99, 1])).toEqual([
      { value: 2 },
      undefined,
      { value: 1 },
    ]);
    verify(1);
  });
});
