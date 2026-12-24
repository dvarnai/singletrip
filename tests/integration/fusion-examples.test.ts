import { beforeEach, describe, expect, it } from "vitest";
import { fused, generateUuidV7 } from "singletrip";
import { createPgSession } from "singletrip/pg";
import type { PgSingleTripSession } from "singletrip/pg";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

export async function reserveStock(
  session: PgSingleTripSession,
  actorId: string,
  itemId: string,
) {
  "use singletrip";
  const {
    rows: [member],
  } = await session.db.query<{ org_id: string; active: boolean }>(
    "SELECT org_id, active FROM members WHERE id = $1",
    [actorId],
  );
  if (!member) {
    return null;
  }
  if (!member.active) {
    return null;
  }
  const changed = await session.db.query<{ available: number }>(
    "UPDATE stock SET available = available - 1 WHERE id = $1 AND org_id = $2 AND available > 0 RETURNING available",
    [itemId, member.org_id],
  );
  return changed.rows[0] ?? null;
}

export async function loadProjectTeam(session: PgSingleTripSession, projectId: string) {
  "use singletrip";
  const [project] = (
    await session.db.query<{ team_id: string }>(
      "SELECT team_id FROM projects WHERE id = $1",
      [projectId],
    )
  ).rows;
  if (!project) {
    return null;
  }
  const team = await session.db.query<{ name: string }>(
    "SELECT name FROM teams WHERE id = $1",
    [project.team_id],
  );
  return team.rows[0] ?? null;
}

@fused
class ProjectService {
  private readonly session: PgSingleTripSession;

  public constructor(session: PgSingleTripSession) {
    this.session = session;
  }

  public team = async (id: string) => {
    const project = await this.session.db.query<{ team_id: string }>(
      "SELECT team_id FROM projects WHERE id = $1",
      [id],
    );
    return this.session.db.query("SELECT name FROM teams WHERE id = $1", [
      project.rows[0]?.team_id,
    ]);
  };
}

const routes = {
  async team(session: PgSingleTripSession, id: string) {
    "use singletrip";
    const project = await session.db.query<{ team_id: string }>(
      "SELECT team_id FROM projects WHERE id = $1",
      [id],
    );
    return session.db.query("SELECT name FROM teams WHERE id = $1", [
      project.rows[0]?.team_id,
    ]);
  },
};

const org = generateUuidV7();
const item = generateUuidV7();
const member = generateUuidV7();
const project = generateUuidV7();

describe("Published raw SQL workflows", () => {
  const { requirePool } = usePostgres(`
    CREATE TABLE members (id uuid PRIMARY KEY, org_id uuid, active boolean);
    CREATE TABLE stock (id uuid PRIMARY KEY, org_id uuid, available integer);
    CREATE TABLE projects (id uuid PRIMARY KEY, team_id uuid);
    CREATE TABLE teams (id uuid PRIMARY KEY, name text);
  `);

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const verify = () => {
      expect(client.queries).toHaveLength(1);
      expect(client.executedSql[0]).toContain("/* singletrip:fuse");
      expect(session.metrics().roundTripsUsed).toBe(1);
    };
    return { client, session, verify };
  }

  beforeEach(async () => {
    const db = requirePool();
    await db.query("TRUNCATE members, stock, projects, teams");
    await db.query("INSERT INTO members VALUES ($1,$2,true)", [member, org]);
    await db.query("INSERT INTO stock VALUES ($1,$2,2)", [item, org]);
    await db.query("INSERT INTO projects VALUES ($1,$2)", [project, org]);
    await db.query("INSERT INTO teams VALUES ($1,'Platform')", [org]);
  });

  it.each(["approved", "missing", "inactive", "other organization", "sold out"])(
    "guards inventory in the skill example for %s",
    async (scenario) => {
      const db = requirePool();
      if (scenario === "inactive") {
        await db.query("UPDATE members SET active=false");
      }
      if (scenario === "other organization") {
        await db.query("UPDATE members SET org_id=$1", [generateUuidV7()]);
      }
      if (scenario === "sold out") {
        await db.query("UPDATE stock SET available=0");
      }
      const actor = scenario === "missing" ? generateUuidV7() : member;
      const { session, client, verify } = request();
      const changed = await reserveStock(session, actor, item);
      expect(changed).toEqual(scenario === "approved" ? { available: 1 } : null);
      verify();
      expect(client.executedSql[0]).toContain('"_st_guard_summary"');
      const current = await db.query("SELECT available FROM stock");
      expect(current.rows).toEqual([
        { available: scenario === "approved" ? 1 : scenario === "sold out" ? 0 : 2 },
      ]);
    },
  );

  it.each([true, false])(
    "returns a team only for an existing project (%s)",
    async (found) => {
      const { session, verify } = request();
      expect(await loadProjectTeam(session, found ? project : generateUuidV7())).toEqual(
        found ? { name: "Platform" } : null,
      );
      verify();
    },
  );

  it.each(["field", "object"])(
    "fuses dependent raw reads on an async %s",
    async (kind) => {
      const { session, verify } = request();
      const result = await (kind === "field"
        ? new ProjectService(session).team(project)
        : routes.team(session, project));
      expect(result.rows).toEqual([{ name: "Platform" }]);
      verify();
    },
  );
});
