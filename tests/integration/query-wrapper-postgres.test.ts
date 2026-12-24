import { fused, generateUuidV7 } from "singletrip";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { beforeEach, describe, expect, it } from "vitest";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

class Directory {
  private readonly session: PgSingleTripSession;

  public constructor(session: PgSingleTripSession) {
    this.session = session;
  }

  public async lookup(actor: string) {
    const db = this.session.db;
    const sql = "SELECT org_id FROM actors WHERE id = $1";
    const {
      rows: [member],
    } = await db.query<{ org_id: string }>(sql, [actor]);
    const result = await db.query<{ id: string; enabled: boolean }>(
      "SELECT id, enabled FROM organizations WHERE id = $1",
      [member?.org_id],
    );
    return result.rows[0];
  }

  public async enabled(org: string) {
    const { rows } = await this.session.db.query<{ enabled: boolean }>(
      "SELECT enabled FROM organizations WHERE id = $1",
      [org],
    );
    return rows[0]?.enabled;
  }

  public async actors(org: string) {
    const { rows } = await this.session.db.query<{ id: string }>(
      "SELECT id FROM actors WHERE org_id = $1 ORDER BY id",
      [org],
    );
    return rows.map(({ id }) => id);
  }

  public async names(org: string) {
    const members = await this.session.db.query<{ id: string }>(
      "SELECT id FROM actors WHERE org_id = $1",
      [org],
    );
    const ids = members.rows.map((member) => member.id);
    const result = await this.session.db.query<{ name: string }>(
      "SELECT name FROM actors WHERE id = ANY($1) ORDER BY name",
      [ids],
    );
    const [first] = result.rows;
    return { names: result.rows, first: first?.name };
  }

  public async increment(org: string) {
    const args = [org];
    const result = await this.session.db.query<{ hits: number }>(
      "UPDATE organizations SET hits = hits + 1 WHERE id = $1 RETURNING hits",
      args,
    );
    return result.rows[0];
  }
}

class Workflow {
  private readonly directory: Directory;

  public constructor(directory: Directory) {
    this.directory = directory;
  }

  @fused
  public async track(actor: string) {
    const org = await this.directory.lookup(actor);
    if (!org?.enabled) {
      return null;
    }
    return await this.directory.increment(org.id);
  }

  @fused
  public async trackIfEnabled(org: string) {
    const enabled = await this.directory.enabled(org);
    if (!enabled) {
      return null;
    }
    return await this.directory.increment(org);
  }

  @fused
  public async countUnlessEmpty(org: string) {
    const ids = await this.directory.actors(org);
    if (ids.length === 0) {
      return null;
    }
    const changed = await this.directory.increment(org);
    return { ids, changed };
  }

  @fused
  public async names(org: string) {
    return await this.directory.names(org);
  }

  @fused({ maxStages: 2 })
  public async requireTwoActors(org: string) {
    const ids = await this.directory.actors(org);
    if (ids.length < 2) {
      return null;
    }
    return await this.directory.increment(org);
  }
}

const active = generateUuidV7();
const disabled = generateUuidV7();
const empty = generateUuidV7();
const alice = generateUuidV7();
const bob = generateUuidV7();
const eve = generateUuidV7();
const missing = generateUuidV7();

describe("inferred raw SQL repositories", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE organizations(id uuid PRIMARY KEY, enabled boolean, hits integer DEFAULT 0);
    CREATE TABLE actors(id uuid PRIMARY KEY, org_id uuid REFERENCES organizations, name text);
  `);

  beforeEach(async () => {
    const db = requirePool();
    await db.query("TRUNCATE organizations CASCADE");
    await db.query(
      "INSERT INTO organizations (id,enabled) VALUES ($1,true), ($2,false), ($3,true)",
      [active, disabled, empty],
    );
    await db.query(
      "INSERT INTO actors VALUES ($1,$2,'Alice'), ($3,$2,'Bob'), ($4,$5,'Eve')",
      [alice, active, bob, eve, disabled],
    );
  });

  function request() {
    const db = requirePool();
    const client = new RecordingPgClient(db);
    const session = createPgSession({ client });
    const workflow = new Workflow(new Directory(session));
    const check = async (hits: number, trips = 1) => {
      expect(client.queries).toHaveLength(trips);
      expect(session.metrics().roundTripsUsed).toBe(trips);
      expect(client.executedSql[0]).toContain("/* singletrip:fuse");
      const state = await db.query("SELECT id, hits FROM organizations ORDER BY id");
      expect(state.rows).toEqual([
        { id: active, hits },
        { id: disabled, hits: 0 },
        { id: empty, hits: 0 },
      ]);
    };
    return { workflow, client, check };
  }

  it.each([
    ["active", alice, true],
    ["disabled", eve, false],
    ["missing", missing, false],
  ] as const)(
    "guards a projected mutation after two dependent reads for %s",
    async (_case, actor, ok) => {
      const { workflow, check, client } = request();
      expect(await workflow.track(actor)).toEqual(ok ? { hits: 1 } : null);
      await check(ok ? 1 : 0);
      expect(client.executedSql[0]).toContain('"_st_guard_summary"');
    },
  );

  it.each([active, empty])(
    "preserves mapped row cardinality for the guard on %s",
    async (org) => {
      const { workflow, check } = request();
      expect(await workflow.countUnlessEmpty(org)).toEqual(
        org === active ? { ids: [alice, bob], changed: { hits: 1 } } : null,
      );
      await check(org === active ? 1 : 0);
    },
  );

  it.each([active, empty])("passes column sets between queries for %s", async (org) => {
    const { workflow, check } = request();
    const names = await requirePool().query(
      "SELECT name FROM actors WHERE org_id=$1 ORDER BY name",
      [org],
    );
    expect(await workflow.names(org)).toEqual({
      names: names.rows,
      first: org === active ? "Alice" : undefined,
    });
    await check(0);
  });

  it.each([active, disabled, missing])(
    "checks projected boolean values before writing to %s",
    async (org) => {
      const { workflow, check } = request();
      expect(await workflow.trackIfEnabled(org)).toEqual(
        org === active ? { hits: 1 } : null,
      );
      await check(org === active ? 1 : 0);
    },
  );

  it.each([active, disabled, empty])(
    "evaluates exact cardinality after replay for %s",
    async (org) => {
      const { workflow, check } = request();
      expect(await workflow.requireTwoActors(org)).toEqual(
        org === active ? { hits: 1 } : null,
      );
      await check(org === active ? 1 : 0, org === active ? 2 : 1);
    },
  );
});
