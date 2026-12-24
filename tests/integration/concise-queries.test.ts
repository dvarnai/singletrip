"use singletrip";

import { fused, generateUuidV7 } from "singletrip";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { assert, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const create = async (session: PgSingleTripSession) =>
  session.db.query<{ id: string }>("INSERT INTO jobs(id) VALUES ($1) RETURNING id", [
    generateUuidV7(),
  ]);

@fused
class Jobs {
  private readonly session: PgSingleTripSession;

  public constructor(session: PgSingleTripSession) {
    this.session = session;
  }

  public readonly load = async (id: string) =>
    this.session.db.query<{ id: string }>("SELECT id FROM jobs WHERE id = $1", [id]);
}

describe("Concise query arrows at runtime", () => {
  const { requirePool } = usePostgres("CREATE TABLE jobs (id uuid PRIMARY KEY)");

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const check = () => {
      expect(client.queries).toHaveLength(1);
      expect(client.executedSql[0]).toContain("/* singletrip:fuse");
      expect(session.metrics().roundTripsUsed).toBe(1);
    };
    return { session, check };
  }

  it("writes once from a module arrow and reads through a detached class field", async () => {
    const write = request();
    const inserted = await create(write.session);
    write.check();
    const job = inserted.rows[0];
    assert(job);
    const read = request();
    const { load } = new Jobs(read.session);
    expect((await load(job.id)).rows).toEqual([job]);
    read.check();
    expect((await requirePool().query("SELECT id FROM jobs")).rows).toEqual([job]);
  });
});
