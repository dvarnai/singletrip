import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  adaptNodePgPool,
  createPgSession,
  pgSql,
} from "../../src/connectors/pg/index.ts";
import type {
  PgDriverClient,
  PgSingleTripSession,
} from "../../src/connectors/pg/index.ts";
import {
  CoalescingRepository,
  InteractiveTransactionForbiddenError,
} from "../../src/index.ts";
import { withDrizzle } from "../../src/orm/drizzle/index.ts";
import { CRM_DDL, crmSchema, organizations } from "../fixtures/crm-schema.ts";

interface KyselyOrganizationsTable {
  id: string;
  name: string;
  credits: number;
  revenue_cents: string;
  active: boolean;
}

interface KyselyMembersTable {
  id: string;
  org_id: string;
  email: string;
  role: string;
}

interface KyselyDealsTable {
  id: string;
  org_id: string;
  title: string;
  amount_cents: number;
}

interface KyselyDatabase {
  organizations: KyselyOrganizationsTable;
  members: KyselyMembersTable;
  deals: KyselyDealsTable;
}

class RawPgOrgRepository extends CoalescingRepository<
  { readonly id: string; readonly name: string; readonly credits: number },
  string,
  PgSingleTripSession
> {
  public constructor(session: PgSingleTripSession) {
    super(session, "raw_orgs");
  }

  protected override async loadByIds(
    ids: readonly string[],
  ): Promise<
    ReadonlyMap<
      string,
      { readonly id: string; readonly name: string; readonly credits: number }
    >
  > {
    const res = await this.session.db.query<{
      readonly id: string;
      readonly name: string;
      readonly credits: number;
    }>("SELECT id, name, credits FROM organizations WHERE id = ANY($1::uuid[])", [ids]);
    return new Map(res.rows.map((row) => [row.id, row]));
  }
}

class CountingPgClient implements PgDriverClient {
  public readonly executedSql: string[] = [];
  private readonly adapted: PgDriverClient;

  public constructor(pool: pg.Pool) {
    this.adapted = adaptNodePgPool(pool);
  }

  public reset(): void {
    this.executedSql.length = 0;
  }

  public query(config: {
    readonly text: string;
    readonly values?: readonly unknown[];
    readonly rowMode?: "array";
    readonly types?: {
      readonly getTypeParser: (
        typeId: number,
        format?: "text" | "binary",
      ) => (value: string) => unknown;
    };
  }): Promise<{
    readonly rows: readonly unknown[];
    readonly rowCount?: number | null;
    readonly command?: string;
  }> {
    this.executedSql.push(config.text);
    return this.adapted.query(config);
  }
}

const ORG_ALPHA_ID = "11111111-1111-4111-8111-111111111111";
const ORG_BETA_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DEAL_ONE_ID = "dddddddd-1111-4111-8111-111111111111";
const LARGE_REVENUE_CENTS = "9007199254740999";

describe("ORM-Agnostic singletrip/pg: Raw pg, Kysely, and Mixed Drizzle Fusion (Docker)", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let pool: pg.Pool | undefined;
  let spyClient: CountingPgClient;

  function requirePool(): pg.Pool {
    if (!pool) {
      throw new Error("PostgreSQL test pool was not initialized.");
    }
    return pool;
  }

  beforeAll(async () => {
    const started = await new PostgreSqlContainer("postgres:16-alpine").start();
    container = started;
    const createdPool = new pg.Pool({
      connectionString: started.getConnectionUri(),
      max: 4,
    });
    pool = createdPool;
    await createdPool.query(CRM_DDL);
    spyClient = new CountingPgClient(createdPool);
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
    if (container) {
      await container.stop();
    }
  });

  beforeEach(async () => {
    const activePool = requirePool();
    await activePool.query(
      "TRUNCATE TABLE audit_logs, deals, members, organizations RESTART IDENTITY CASCADE",
    );
    await activePool.query(
      `INSERT INTO organizations (id, name, credits, revenue_cents, metadata, active)
       VALUES
         ($1, 'Alpha Corp', 4, $3, '{"tier":"enterprise","region":"eu-central-1"}'::jsonb, true),
         ($2, 'Beta Studio', 1, 500, '{"tier":"starter","region":"us-east-1"}'::jsonb, true)`,
      [ORG_ALPHA_ID, ORG_BETA_ID, LARGE_REVENUE_CENTS],
    );
    await activePool.query(
      `INSERT INTO members (id, org_id, email, role)
       VALUES ($1, $2, 'admin@alpha.test', 'admin')`,
      [MEMBER_ADMIN_ID, ORG_ALPHA_ID],
    );
    await activePool.query(
      `INSERT INTO deals (id, org_id, owner_id, title, amount_cents)
       VALUES ($1, $2, $3, 'Platform Migration', 180000)`,
      [DEAL_ONE_ID, ORG_ALPHA_ID, MEMBER_ADMIN_ID],
    );
    spyClient.reset();
  });

  it("fuses raw pg queries + ORM-agnostic CoalescingRepository lookups in 1 RTT and executes raw pgSql guarded CTE mutations", async () => {
    const pgSession = createPgSession({
      client: spyClient,
      sessionOptions: { maxRoundTrips: 2 },
    });
    const rawOrgRepo = new RawPgOrgRepository(pgSession);

    const [alpha, beta, rawDealCount] = await Promise.all([
      rawOrgRepo.findById(ORG_ALPHA_ID),
      rawOrgRepo.findById(ORG_BETA_ID),
      pgSession.db.query<{ readonly total: number; readonly max_rev: string }>(
        "SELECT count(*)::int AS total, max(revenue_cents) AS max_rev FROM organizations",
      ),
    ]);

    expect(spyClient.executedSql).toHaveLength(1);
    expect(alpha?.name).toBe("Alpha Corp");
    expect(beta?.name).toBe("Beta Studio");
    expect(rawDealCount.rows[0]).toEqual({
      total: 2,
      max_rev: LARGE_REVENUE_CENTS,
    });

    pgSession.addContextGuard(
      "auth:admin",
      pgSql`SELECT id FROM members WHERE id = ${MEMBER_ADMIN_ID} AND role = ${"admin"}`,
    );

    await expect(
      pgSession.db.query("UPDATE organizations SET credits = 0"),
    ).rejects.toThrow(/unverified context guards/iu);

    const mutation = await pgSession.mutate({
      steps: {
        debit: pgSession.step.raw<{ readonly id: string; readonly credits: number }>({
          kind: "update",
          unguarded: pgSql`UPDATE organizations SET credits = credits - 1 WHERE id = ${ORG_ALPHA_ID} RETURNING id, credits`,
          guarded: (gate) =>
            pgSql`UPDATE organizations SET credits = credits - 1 WHERE id = ${ORG_ALPHA_ID} AND ${pgSql.raw(gate)} RETURNING id, credits`,
        }),
      },
    });

    expect(spyClient.executedSql).toHaveLength(2);
    expect(mutation.ok).toBe(true);
    if (mutation.ok) {
      expect(mutation.results.debit[0]).toEqual({
        id: ORG_ALPHA_ID,
        credits: 3,
      });
    }
  });

  it("fuses Kysely queries automatically via asPgPool(), accepts Kysely builders as guards without .compile(), and blocks Kysely interactive transactions", async () => {
    const pgSession = createPgSession({ client: spyClient });
    const kysely = new Kysely<KyselyDatabase>({
      dialect: new PostgresDialect({
        pool: pgSession.db.asPgPool(),
      }),
    });

    await expect(
      kysely.transaction().execute(async (trx) => {
        await trx.selectFrom("organizations").selectAll().execute();
      }),
    ).rejects.toBeInstanceOf(InteractiveTransactionForbiddenError);
    expect(spyClient.executedSql).toHaveLength(0);

    // Pass Kysely SelectQueryBuilder directly as a context guard (no .compile() call!)
    pgSession.addContextGuard(
      "auth:kysely_admin",
      kysely
        .selectFrom("members")
        .select("id")
        .where("id", "=", MEMBER_ADMIN_ID)
        .where("role", "=", "admin"),
    );

    const outcome = await pgSession.readWithGuards({}, () =>
      Promise.all([
        kysely
          .selectFrom("organizations")
          .select(["id", "name", "revenue_cents"])
          .orderBy("name")
          .execute(),
        kysely
          .selectFrom("deals")
          .select(["id", "title", "amount_cents"])
          .where("org_id", "=", ORG_ALPHA_ID)
          .execute(),
      ]),
    );

    await kysely.destroy();

    expect(spyClient.executedSql).toHaveLength(1);
    expect(pgSession.metrics().roundTripsUsed).toBe(1);
    expect(pgSession.metrics().statementsExecuted).toBe(3);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      const [orgs, orgDeals] = outcome.data;
      expect(orgs[0]).toEqual({
        id: ORG_ALPHA_ID,
        name: "Alpha Corp",
        revenue_cents: LARGE_REVENUE_CENTS,
      });
      expect(orgDeals[0]?.title).toBe("Platform Migration");
    }
  });

  it("fuses Kysely (object-mode) + official Drizzle relational query (array-mode) + raw pg in the SAME tick and 1 wire round trip", async () => {
    const pgSession = createPgSession({ client: spyClient });
    const drizzleSession = withDrizzle(pgSession, { schema: crmSchema });
    const kysely = new Kysely<KyselyDatabase>({
      dialect: new PostgresDialect({
        pool: pgSession.db.asPgPool(),
      }),
    });

    const [kyselyDeals, drizzleRelationalOrg, rawMemberCount] = await Promise.all([
      kysely.selectFrom("deals").select(["id", "title"]).execute(),
      drizzleSession.db.query.organizations.findFirst({
        where: eq(organizations.id, ORG_ALPHA_ID),
        with: {
          deals: true,
          members: true,
        },
      }),
      pgSession.db.query<{ readonly total: number }>(
        "SELECT count(*)::int AS total FROM members WHERE org_id = $1",
        [ORG_ALPHA_ID],
      ),
    ]);

    await kysely.destroy();

    expect(spyClient.executedSql).toHaveLength(1);
    expect(pgSession.metrics().roundTripsUsed).toBe(1);
    expect(pgSession.metrics().statementsExecuted).toBe(3);

    expect(kyselyDeals).toEqual([{ id: DEAL_ONE_ID, title: "Platform Migration" }]);
    expect(drizzleRelationalOrg?.name).toBe("Alpha Corp");
    expect(drizzleRelationalOrg?.deals).toHaveLength(1);
    expect(drizzleRelationalOrg?.members).toHaveLength(1);
    expect(rawMemberCount.rows[0]?.total).toBe(1);
  });
});
