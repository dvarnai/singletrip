import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { and, count, eq, gt, max, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adaptNodePgPool, compilePgMutationPlan } from "../../src/connectors/pg/index.ts";
import type { PgDriverClient } from "../../src/connectors/pg/index.ts";
import {
  createDrizzlePgSession,
  withDrizzle,
  withDrizzlePgPoolSession,
} from "../../src/orm/drizzle/index.ts";
import { withHyperdriveSession } from "../../src/platforms/cloudflare/index.ts";
import {
  InteractiveTransactionForbiddenError,
  RoundTripBudgetExceededError,
} from "../../src/index.ts";
import {
  DealRepository,
  MemberRepository,
  OrganizationRepository,
} from "../fixtures/crm-repositories.ts";
import {
  CRM_DDL,
  auditLogs,
  crmSchema,
  deals,
  members,
  organizations,
} from "../fixtures/crm-schema.ts";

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
const MEMBER_VIEWER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DEAL_ONE_ID = "dddddddd-1111-4111-8111-111111111111";
const DEAL_TWO_ID = "dddddddd-2222-4222-8222-222222222222";
const LARGE_REVENUE_CENTS = 9_007_199_254_740_999n;

describe("PostgreSQL + Hyperdrive 1-RTT Integration (Docker)", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let pool: pg.Pool | undefined;
  let spyClient: CountingPgClient;

  function requirePool(): pg.Pool {
    if (!pool) {
      throw new Error("PostgreSQL test pool was not initialized.");
    }
    return pool;
  }

  function requireContainer(): StartedPostgreSqlContainer {
    if (!container) {
      throw new Error("PostgreSQL test container was not initialized.");
    }
    return container;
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
      `INSERT INTO organizations (id, name, credits, revenue_cents, metadata, active, created_at)
       VALUES
         ($1, 'Alpha Corp', 3, $3, '{"tier":"enterprise","region":"eu-central-1"}'::jsonb, true, '2026-12-20T10:00:00Z'),
         ($2, 'Beta Empty LLC', 0, 5000, '{"tier":"starter","region":"us-east-1"}'::jsonb, true, '2026-12-21T12:30:00Z')`,
      [ORG_ALPHA_ID, ORG_BETA_ID, LARGE_REVENUE_CENTS.toString()],
    );
    await activePool.query(
      `INSERT INTO members (id, org_id, email, role)
       VALUES
         ($1, $3, 'admin@alpha.test', 'admin'),
         ($2, $3, 'viewer@alpha.test', 'viewer')`,
      [MEMBER_ADMIN_ID, MEMBER_VIEWER_ID, ORG_ALPHA_ID],
    );
    await activePool.query(
      `INSERT INTO deals (id, org_id, owner_id, title, amount_cents, created_at)
       VALUES
         ($1, $3, $4, 'Global Rollout', 250000, '2026-12-22T09:00:00Z'),
         ($2, $3, NULL, 'Unassigned Renewal', 75000, '2026-12-23T15:00:00Z')`,
      [DEAL_ONE_ID, DEAL_TWO_ID, ORG_ALPHA_ID, MEMBER_ADMIN_ID],
    );
    spyClient.reset();
  });

  it("fuses standard Drizzle selects, joins with duplicate column names, aggregates, 64-bit bigints, dates, jsonb, and relational queries into 1 wire round trip", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });

    const [activeOrgs, dealsWithOwners, dealAggregates, relationalAlpha] =
      await Promise.all([
        session.db
          .select()
          .from(organizations)
          .where(eq(organizations.active, true))
          .orderBy(organizations.name),
        session.db
          .select({
            deal: deals,
            owner: members,
          })
          .from(deals)
          .leftJoin(members, eq(deals.ownerId, members.id))
          .where(eq(deals.orgId, ORG_ALPHA_ID))
          .orderBy(deals.title),
        session.db
          .select({
            totalDeals: count(),
            latestDealAt: max(deals.createdAt),
          })
          .from(deals)
          .where(eq(deals.orgId, ORG_ALPHA_ID)),
        session.db.query.organizations.findFirst({
          where: eq(organizations.id, ORG_ALPHA_ID),
          with: {
            deals: true,
            members: true,
          },
        }),
      ]);

    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(session.metrics().statementsExecuted).toBe(4);

    expect(activeOrgs).toHaveLength(2);
    expect(activeOrgs[0]?.name).toBe("Alpha Corp");
    expect(activeOrgs[0]?.revenueCents).toBe(LARGE_REVENUE_CENTS);
    expect(activeOrgs[0]?.metadata).toEqual({
      tier: "enterprise",
      region: "eu-central-1",
    });
    expect(activeOrgs[0]?.createdAt).toBeInstanceOf(Date);

    expect(dealsWithOwners).toHaveLength(2);
    expect(dealsWithOwners[0]?.deal.title).toBe("Global Rollout");
    expect(dealsWithOwners[0]?.owner?.email).toBe("admin@alpha.test");
    expect(dealsWithOwners[1]?.deal.title).toBe("Unassigned Renewal");
    expect(dealsWithOwners[1]?.owner).toBeNull();

    expect(dealAggregates[0]?.totalDeals).toBe(2);
    expect(dealAggregates[0]?.latestDealAt).toBeInstanceOf(Date);

    expect(relationalAlpha?.name).toBe("Alpha Corp");
    expect(relationalAlpha?.deals).toHaveLength(2);
    expect(relationalAlpha?.members).toHaveLength(2);
  });

  it("coalesces multiple repository lookups per table and fuses across 3 repositories into 1 wire round trip", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const orgRepo = new OrganizationRepository(session);
    const memberRepo = new MemberRepository(session);
    const dealRepo = new DealRepository(session);

    const [alpha, beta, alphaDuplicate, membersBatch, adminByEmail, alphaDeals] =
      await Promise.all([
        orgRepo.findById(ORG_ALPHA_ID),
        orgRepo.findById(ORG_BETA_ID),
        orgRepo.findById(ORG_ALPHA_ID),
        memberRepo.findByIds([MEMBER_ADMIN_ID, MEMBER_VIEWER_ID]),
        memberRepo.findByEmail("admin@alpha.test"),
        dealRepo.listByOrg(ORG_ALPHA_ID),
      ]);

    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(session.metrics().statementsExecuted).toBe(4);
    expect(session.metrics().coalescedLookups).toBeGreaterThanOrEqual(2);

    expect(alpha?.name).toBe("Alpha Corp");
    expect(beta?.name).toBe("Beta Empty LLC");
    expect(alphaDuplicate?.id).toBe(ORG_ALPHA_ID);
    expect(membersBatch).toHaveLength(2);
    expect(adminByEmail?.id).toBe(MEMBER_ADMIN_ID);
    expect(alphaDeals.map((deal) => deal.title)).toEqual([
      "Global Rollout",
      "Unassigned Renewal",
    ]);
  });

  it("executes lazy middleware context guards + data reads in 1 round trip via readWithGuards", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const dealRepo = new DealRepository(session);

    session.addContextGuard(
      "isAdmin",
      session.db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, MEMBER_VIEWER_ID), eq(members.role, "admin"))),
    );

    const denied = await session.readWithGuards(
      {
        orgExists: session.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, ORG_ALPHA_ID)),
      },
      () => dealRepo.listByOrg(ORG_ALPHA_ID),
    );

    expect(spyClient.executedSql).toHaveLength(1);
    expect(denied).toEqual({
      ok: false,
      failedGuards: ["isAdmin"],
    });
  });

  it("executes context guards + explicit quota guards + multi-table writes (with DB defaults & serial PK) atomically in 1 round trip", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const orgRepo = new OrganizationRepository(session);
    const dealRepo = new DealRepository(session);

    session.addContextGuard(
      "authenticatedAdmin",
      session.db
        .select({ id: members.id })
        .from(members)
        .where(
          and(
            eq(members.id, MEMBER_ADMIN_ID),
            eq(members.orgId, ORG_ALPHA_ID),
            eq(members.role, "admin"),
          ),
        ),
    );

    const outcome = await session.mutate({
      guards: {
        hasCredits: session.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(and(eq(organizations.id, ORG_ALPHA_ID), gt(organizations.credits, 0))),
      },
      steps: {
        createdDeal: dealRepo.createStep({
          orgId: ORG_ALPHA_ID,
          ownerId: MEMBER_ADMIN_ID,
          title: "Expansion Pack",
          amountCents: 120_000,
        }),
        debitOrg: orgRepo.debitCreditStep(ORG_ALPHA_ID),
        audit: dealRepo.recordAuditStep({
          orgId: ORG_ALPHA_ID,
          actorId: MEMBER_ADMIN_ID,
          action: "deal.created",
        }),
      },
    });

    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.results.createdDeal[0]?.title).toBe("Expansion Pack");
      expect(outcome.results.createdDeal[0]?.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
      expect(outcome.results.createdDeal[0]?.createdAt).toBeInstanceOf(Date);
      expect(outcome.results.debitOrg[0]?.remainingCredits).toBe(2);
      expect(outcome.results.audit).toEqual([]);
    }

    const auditCount = await requirePool().query<{ total: string }>(
      "SELECT count(*)::text AS total FROM audit_logs WHERE org_id = $1",
      [ORG_ALPHA_ID],
    );
    expect(auditCount.rows[0]?.total).toBe("1");
  });

  it("prevents all writes and reports failed guard names in 1 round trip when a mutation guard fails", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const orgRepo = new OrganizationRepository(session);
    const dealRepo = new DealRepository(session);

    const outcome = await session.mutate({
      guards: {
        hasCredits: session.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(and(eq(organizations.id, ORG_BETA_ID), gt(organizations.credits, 0))),
      },
      steps: {
        createdDeal: dealRepo.createStep({
          orgId: ORG_BETA_ID,
          ownerId: MEMBER_ADMIN_ID,
          title: "Should Not Exist",
          amountCents: 99_000,
        }),
        debitOrg: orgRepo.debitCreditStep(ORG_BETA_ID),
        audit: dealRepo.recordAuditStep({
          orgId: ORG_BETA_ID,
          actorId: MEMBER_ADMIN_ID,
          action: "deal.blocked",
        }),
      },
    });

    expect(spyClient.executedSql).toHaveLength(1);
    expect(outcome).toEqual({
      ok: false,
      failedGuards: ["hasCredits"],
    });

    const verifyDeals = await requirePool().query(
      "SELECT id FROM deals WHERE org_id = $1",
      [ORG_BETA_ID],
    );
    const verifyOrg = await requirePool().query<{ credits: number }>(
      "SELECT credits FROM organizations WHERE id = $1",
      [ORG_BETA_ID],
    );
    const verifyAudit = await requirePool().query(
      "SELECT id FROM audit_logs WHERE org_id = $1",
      [ORG_BETA_ID],
    );

    expect(verifyDeals.rows).toHaveLength(0);
    expect(verifyOrg.rows[0]?.credits).toBe(0);
    expect(verifyAudit.rows).toHaveLength(0);
  });

  it("short-circuits downstream guards via CASE WHEN and skips target table scans via One-Time Filter (EXPLAIN ANALYZE)", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const orgRepo = new OrganizationRepository(session);

    const missingSessionOrgId = "00000000-0000-4000-8000-000000000000";
    session.addContextGuard(
      "auth:session_active",
      session.db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, missingSessionOrgId)),
    );

    const outcome = await session.mutate({
      guards: {
        // ORG_BETA_ID has credits = 0; if this guard executes at runtime, 100 / credits throws 22012 division_by_zero.
        "domain:must_never_execute": session.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(
            and(
              eq(organizations.id, ORG_BETA_ID),
              sql`(100 / ${organizations.credits}) > 0`,
            ),
          ),
      },
      steps: {
        debitOrg: orgRepo.debitCreditStep(ORG_ALPHA_ID),
      },
    });

    expect(spyClient.executedSql).toHaveLength(1);
    expect(outcome).toEqual({
      ok: false,
      failedGuards: ["auth:session_active"],
    });

    const explainTarget = compilePgMutationPlan({
      guards: [
        {
          name: "auth:session_active",
          query: session.db
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, missingSessionOrgId))
            .toSQL(),
        },
      ],
      steps: [orgRepo.debitCreditStep(ORG_ALPHA_ID).toMutationStepSpec("debitOrg")],
    });

    interface ExplainPlanNode {
      readonly "Node Type"?: string;
      readonly Operation?: string;
      readonly "Relation Name"?: string;
      readonly "Actual Loops"?: number;
      readonly Plans?: readonly ExplainPlanNode[];
    }

    const explainResult = await requirePool().query<{
      "QUERY PLAN": readonly { readonly Plan?: ExplainPlanNode }[];
    }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${explainTarget.sql}`, [...explainTarget.params]);
    const rootPlan = explainResult.rows[0]?.["QUERY PLAN"][0];
    const explainJson = JSON.stringify(rootPlan ?? {});
    expect(explainJson).toContain('"One-Time Filter"');

    function findUpdateScanLoops(
      node: ExplainPlanNode | undefined,
      insideModifyUpdate = false,
    ): number | null {
      if (!node) {
        return null;
      }
      const inUpdate =
        insideModifyUpdate ||
        (node["Node Type"] === "ModifyTable" && node.Operation === "Update");
      if (
        inUpdate &&
        node["Node Type"] !== "ModifyTable" &&
        node["Relation Name"] === "organizations" &&
        typeof node["Actual Loops"] === "number"
      ) {
        return node["Actual Loops"];
      }
      if (node.Plans) {
        for (const child of node.Plans) {
          const found = findUpdateScanLoops(child, inUpdate);
          if (found !== null) {
            return found;
          }
        }
      }
      return null;
    }

    expect(findUpdateScanLoops(rootPlan?.Plan)).toBe(0);
  });

  it("supports onConflictDoUpdate and delete steps inside 1-RTT mutation plans", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });

    const outcome = await session.mutate({
      guards: {
        orgActive: session.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, ORG_ALPHA_ID)),
      },
      steps: {
        upsertedMember: session.step
          .insert(members)
          .values({
            id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            orgId: ORG_ALPHA_ID,
            email: "viewer@alpha.test",
            role: "editor",
          })
          .onConflictDoUpdate({
            target: members.email,
            set: { role: sql`'editor'` },
          })
          .returning({ id: members.id, role: members.role }),
        removedDeal: session.step
          .delete(deals)
          .where(eq(deals.id, DEAL_TWO_ID))
          .returning({ id: deals.id }),
      },
    });

    expect(spyClient.executedSql).toHaveLength(1);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.results.upsertedMember[0]).toEqual({
        id: MEMBER_VIEWER_ID,
        role: "editor",
      });
      expect(outcome.results.removedDeal[0]).toEqual({ id: DEAL_TWO_ID });
    }
  });

  it("blocks sequential waterfalls after 1 RTT and forbids interactive db.transaction()", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });

    await expect(
      session.db.transaction(async (tx) => {
        await tx.select().from(organizations);
      }),
    ).rejects.toBeInstanceOf(InteractiveTransactionForbiddenError);
    expect(spyClient.executedSql).toHaveLength(0);

    await session.db.select().from(organizations);
    expect(spyClient.executedSql).toHaveLength(1);

    await expect(session.db.select().from(deals)).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    expect(spyClient.executedSql).toHaveLength(1);

    const allowedSecond = await session.withAdditionalBudget(
      1,
      "explicit-two-stage-workflow",
      () => session.db.select().from(auditLogs),
    );
    expect(allowedSecond).toEqual([]);
    expect(spyClient.executedSql).toHaveLength(2);
  });

  it("works standalone via pure singletrip/postgres pool helpers and via first-party singletrip/cloudflare Hyperdrive bindings", async () => {
    const connectionUri = requireContainer().getConnectionUri();
    const adaptedClient = adaptNodePgPool(requirePool());
    const directSession = createDrizzlePgSession({
      client: adaptedClient,
      schema: crmSchema,
    });
    const directOrgs = await directSession.db.select().from(organizations);
    expect(directOrgs).toHaveLength(2);
    expect(directSession.metrics().roundTripsUsed).toBe(1);

    const standalonePoolPayload = await withDrizzlePgPoolSession({
      connectionString: connectionUri,
      schema: crmSchema,
      action: async (session) => {
        const orgRepo = new OrganizationRepository(session);
        const org = await orgRepo.findById(ORG_ALPHA_ID);
        return { name: org?.name ?? null, rtts: session.metrics().roundTripsUsed };
      },
    });
    expect(standalonePoolPayload).toEqual({ name: "Alpha Corp", rtts: 1 });

    const hyperdriveBinding = {
      connectionString: connectionUri,
    };

    const payload = await withHyperdriveSession({
      binding: hyperdriveBinding,
      action: async (pgSession) => {
        const session = withDrizzle(pgSession, { schema: crmSchema });
        const orgRepo = new OrganizationRepository(session);
        const dealRepo = new DealRepository(session);
        const [org, orgDeals] = await Promise.all([
          orgRepo.findById(ORG_ALPHA_ID),
          dealRepo.listByOrg(ORG_ALPHA_ID),
        ]);
        return {
          orgName: org?.name ?? null,
          dealCount: orgDeals.length,
          metrics: session.metrics(),
        };
      },
    });

    expect(payload.orgName).toBe("Alpha Corp");
    expect(payload.dealCount).toBe(2);
    expect(payload.metrics.roundTripsUsed).toBe(1);
    expect(payload.metrics.statementsExecuted).toBe(2);
  });
});
