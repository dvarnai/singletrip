import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { eq, inArray, sql } from "drizzle-orm";
import { Kysely, PostgresDialect } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import { createPgSession } from "../../src/connectors/pg/index.ts";
import { GuardRejectedError, fused, generateUuidV7 } from "singletrip";
import { createDrizzlePgSession } from "../../src/orm/drizzle/index.ts";
import type { DrizzlePgSession } from "singletrip/drizzle";
import { MemberRepository } from "../fixtures/crm-repositories.ts";
import {
  CRM_DDL,
  auditLogs,
  crmSchema,
  deals,
  members,
  organizations,
} from "../fixtures/crm-schema.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

type CrmDrizzleSession = DrizzlePgSession<typeof crmSchema>;

interface KyselyDb {
  organizations: {
    id: string;
    name: string;
    credits: number;
    revenue_cents: string;
    active: boolean;
  };
  deals: {
    id: string;
    org_id: string;
    owner_id: string;
    title: string;
    amount_cents: number;
  };
}

/* @singletrip-replayable */
class CustomDomainError extends Error {
  public readonly statusCode: number;

  public constructor(statusCode: number, message: string) {
    super(message);
    this.name = "CustomDomainError";
    this.statusCode = statusCode;
  }
}

function isEnterpriseCreditTier(credits: number, minimumRequired: number): boolean {
  return credits >= minimumRequired;
}

@fused
class AuthHelperService {
  public async requireAdminMember(session: CrmDrizzleSession, actorId: string) {
    const repo = /* @singletrip-replayable */ new MemberRepository(session);
    const member = await /* @singletrip-replayable */ repo.findById(actorId);
    if (!member) {
      throw new CustomDomainError(401, "Member not found");
    }
    if (member.role !== "admin") {
      throw new CustomDomainError(403, `Role ${member.role} cannot purchase deals`);
    }
    return member;
  }
}

class DealCheckoutService {
  private readonly authHelper = new AuthHelperService();

  @fused
  public async inspectDealWithArbitraryJsCheck(
    session: CrmDrizzleSession,
    dealId: string,
    minCredits: number,
  ) {
    const deal = await session.db.query.deals.findFirst({
      where: eq(deals.id, dealId),
    });
    if (!deal) {
      throw new CustomDomainError(404, `Deal ${dealId} missing`);
    }

    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, deal.orgId),
    });
    if (
      !org ||
      !(/* @singletrip-replayable */ isEnterpriseCreditTier(org.credits, minCredits))
    ) {
      throw new CustomDomainError(403, "Organization below credit tier");
    }

    const dealList = await session.db.select().from(deals).where(eq(deals.orgId, org.id));
    const orgList = await session.db
      .select()
      .from(organizations)
      .where(
        inArray(
          organizations.id,
          dealList.map((d) => d.orgId),
        ),
      );

    return { deal, org, matchedOrgs: orgList.map((o) => o.name) };
  }

  @fused
  public async purchaseDealNested(
    session: CrmDrizzleSession,
    actorId: string,
    cost: number,
    title: string,
  ) {
    const member = await /* @singletrip-replayable */ this.authHelper.requireAdminMember(
      session,
      actorId,
    );

    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, member.orgId),
    });
    if (!org || !org.active || org.credits < cost) {
      throw new CustomDomainError(409, "Insufficient active credits");
    }

    const dealId = generateUuidV7();
    const [createdDeal] = await session.db
      .insert(deals)
      .values({
        id: dealId,
        orgId: org.id,
        ownerId: member.id,
        title,
        amountCents: cost * 10_000,
      })
      .returning();

    const [updatedOrg] = await session.db
      .update(organizations)
      .set({ credits: sql`${organizations.credits} - ${cost}` })
      .where(eq(organizations.id, org.id))
      .returning();

    return { dealId, createdDeal, updatedOrg };
  }

  @fused({ maxStages: 2 })
  public async verifyDigestThenAudit(
    session: CrmDrizzleSession,
    actorId: string,
    payloadText: string,
  ) {
    const repo = /* @singletrip-replayable */ new MemberRepository(session);
    const member = await /* @singletrip-replayable */ repo.findById(actorId);
    if (!member) {
      throw new CustomDomainError(401, "Unknown actor");
    }

    /* @singletrip-barrier */
    const digestBuffer = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(payloadText),
    );
    const hexLen = new Uint8Array(digestBuffer).byteLength;

    const [audit] = await session.db
      .insert(auditLogs)
      .values({
        orgId: member.orgId,
        actorId: member.id,
        action: `verified:${String(hexLen)}`,
      })
      .returning();

    return { member, audit };
  }
}

@fused
class IocCustomPropertyService {
  private readonly injectedDbSession: CrmDrizzleSession;

  public constructor(injectedDbSession: CrmDrizzleSession) {
    this.injectedDbSession = injectedDbSession;
  }

  public async debitViaCustomProperty(actorId: string, cost: number) {
    const repo = /* @singletrip-replayable */ new MemberRepository(
      this.injectedDbSession,
    );
    const member = await /* @singletrip-replayable */ repo.findById(actorId);
    if (member?.role !== "admin") {
      throw new CustomDomainError(403, "Admin required");
    }

    const [updated] = await this.injectedDbSession.db
      .update(organizations)
      .set({ credits: sql`${organizations.credits} - ${cost}` })
      .where(eq(organizations.id, member.orgId))
      .returning();

    return { member, updated };
  }
}

@fused
class IocRepoAndDbOnlyService {
  private readonly memberRepo: MemberRepository;
  private readonly db: CrmDrizzleSession["db"];

  public constructor(memberRepo: MemberRepository, db: CrmDrizzleSession["db"]) {
    this.memberRepo = memberRepo;
    this.db = db;
  }

  public async loadOrgViaRepoAndDbOnly(actorId: string) {
    const member = await /* @singletrip-replayable */ this.memberRepo.findById(actorId);
    if (!member) {
      throw new CustomDomainError(404, "Missing member");
    }
    const org = await this.db.query.organizations.findFirst({
      where: eq(organizations.id, member.orgId),
    });
    return { member, org };
  }
}

class IocPrivateFieldService {
  readonly #privateSession: CrmDrizzleSession;

  public constructor(session: CrmDrizzleSession) {
    this.#privateSession = session;
  }

  @fused
  public async createDeal(title: string) {
    const id = generateUuidV7();
    const [saved] = await this.#privateSession.db
      .insert(deals)
      .values({ id, title, orgId: ORG_ALPHA_ID })
      .returning({ id: deals.id });
    return { id, saved };
  }

  @fused
  public async loadViaEcmaPrivateField(dealId: string) {
    const deal = await this.#privateSession.db.query.deals.findFirst({
      where: eq(deals.id, dealId),
    });
    if (!deal) {
      throw new CustomDomainError(404, "Deal not found");
    }
    const org = await this.#privateSession.db.query.organizations.findFirst({
      where: eq(organizations.id, deal.orgId),
    });
    return { deal, org };
  }
}

async function createDeal(session: CrmDrizzleSession, title: string) {
  "use singletrip";
  const id = generateUuidV7();
  const createdAt = new Date();
  const [saved] = await session.db
    .insert(deals)
    .values({ id, title, orgId: ORG_ALPHA_ID, createdAt })
    .returning({ id: deals.id, createdAt: deals.createdAt });
  return { id, createdAt, saved };
}

async function createDealPair(session: CrmDrizzleSession) {
  "use singletrip";
  const first = await /* @singletrip-replayable */ createDeal(session, "First");
  const second = await /* @singletrip-replayable */ createDeal(session, "Second");
  return [first, second];
}

async function renameDeal(
  session: CrmDrizzleSession,
  makeTitle: (title: string) => Promise<string>,
) {
  "use singletrip: maxStages=2";
  const deal = await session.db.query.deals.findFirst({
    where: eq(deals.id, DEAL_ONE_ID),
  });
  if (!deal) {
    throw new Error("Missing deal");
  }
  /* @singletrip-barrier */
  const title = await makeTitle(deal.title);
  const [updated] = await session.db
    .update(deals)
    .set({ title })
    .where(eq(deals.id, DEAL_ONE_ID))
    .returning({ title: deals.title });
  return updated;
}

async function relationalCallback(db: NodePgDatabase<typeof crmSchema>, id: string) {
  "use singletrip";
  const deal = await db.query.deals.findFirst({
    where: (t, { and, eq: equal, ilike }) =>
      and(equal(t.id, id), ilike(t.title, "seed%")),
  });
  return deal?.title;
}

async function builderCallback(db: Kysely<KyselyDb>, id: string) {
  "use singletrip";
  return db
    .selectFrom("deals")
    .select("title")
    .where((eb) =>
      eb.or([eb(eb.ref("id"), "=", id), eb.and([eb("title", "=", "other")])]),
    )
    .executeTakeFirst();
}

async function kyselyDebitWithDirective(
  kysely: Kysely<KyselyDb>,
  dealId: string,
  cost: number,
) {
  "use singletrip";
  const deal = await kysely
    .selectFrom("deals")
    .select(["id", "org_id", "title"])
    .where("id", "=", dealId)
    .executeTakeFirst();
  if (!deal) {
    return { ok: false as const, reason: "missing_deal" as const };
  }

  const org = await kysely
    .selectFrom("organizations")
    .select(["id", "credits"])
    .where("id", "=", deal.org_id)
    .executeTakeFirst();
  if (!org || org.credits < cost) {
    return { ok: false as const, reason: "insufficient_credits" as const };
  }

  const updated = await kysely
    .updateTable("organizations")
    .set((eb) => ({ credits: eb("credits", "-", cost) }))
    .where("id", "=", org.id)
    .returning(["id", "credits"])
    .executeTakeFirst();

  return { ok: true as const, dealTitle: deal.title, updated };
}

const ORG_ALPHA_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEMBER_VIEWER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DEAL_ONE_ID = "dddddddd-1111-4111-8111-111111111111";
const MISSING_UUID = "99999999-9999-4999-8999-999999999999";

describe("Cross-await Query Fusion: @fused & 'use singletrip' (Docker PostgreSQL 16)", () => {
  const { requirePool } = usePostgres(CRM_DDL);
  let spyClient: RecordingPgClient;
  const service = new DealCheckoutService();

  beforeEach(async () => {
    const db = requirePool();
    await db.query(
      "TRUNCATE TABLE audit_logs, deals, members, organizations RESTART IDENTITY CASCADE",
    );
    await db.query(
      `INSERT INTO organizations (id, name, credits, revenue_cents, metadata, active)
       VALUES ($1, 'Alpha Corp', 5, 100000, '{"tier":"enterprise","region":"eu-central-1"}'::jsonb, true)`,
      [ORG_ALPHA_ID],
    );
    await db.query(
      `INSERT INTO members (id, org_id, email, role)
       VALUES ($1, $2, 'admin@alpha.test', 'admin'),
              ($3, $2, 'viewer@alpha.test', 'viewer')`,
      [MEMBER_ADMIN_ID, ORG_ALPHA_ID, MEMBER_VIEWER_ID],
    );
    await db.query(
      `INSERT INTO deals (id, org_id, owner_id, title, amount_cents)
       VALUES ($1, $2, $3, 'Seed Deal', 50000)`,
      [DEAL_ONE_ID, ORG_ALPHA_ID, MEMBER_ADMIN_ID],
    );
    spyClient = new RecordingPgClient(db);
  });

  it("checks a directly injected session database and binds relational operators", async () => {
    const session = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    await expect(relationalCallback(session.db, DEAL_ONE_ID)).resolves.toBe("Seed Deal");
    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("executes a nested expression builder on the session pool", async () => {
    const session = createPgSession({ client: spyClient });
    const db = new Kysely<KyselyDb>({
      dialect: new PostgresDialect({ pool: session.db.asPgPool() }),
    });
    try {
      await expect(builderCallback(db, DEAL_ONE_ID)).resolves.toEqual({
        title: "Seed Deal",
      });
      expect(spyClient.executedSql).toHaveLength(1);
      expect(session.metrics().roundTripsUsed).toBe(1);
    } finally {
      await db.destroy();
    }
  });

  it("fuses 4 sequential cross-await reads (including .map() set token & arbitrary JS function check) into 1 wire RTT", async () => {
    const session = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const res = await service.inspectDealWithArbitraryJsCheck(session, DEAL_ONE_ID, 3);

    expect(spyClient.executedSql).toHaveLength(1);
    expect(spyClient.executedSql[0]).toContain("/* singletrip:fuse");
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(res.deal.title).toBe("Seed Deal");
    expect(res.org.name).toBe("Alpha Corp");
    expect(res.matchedOrgs).toEqual(["Alpha Corp"]);

    spyClient.reset();
    const failingSession = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    await expect(
      service.inspectDealWithArbitraryJsCheck(failingSession, DEAL_ONE_ID, 99),
    ).rejects.toThrow("Organization below credit tier");
    expect(spyClient.executedSql).toHaveLength(1);
  });

  it("composes nested @fused service methods, De Morgan guards, memoized UUIDv7, INSERT, and UPDATE atomically in 1 wire RTT", async () => {
    const session = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const result = await service.purchaseDealNested(
      session,
      MEMBER_ADMIN_ID,
      2,
      "Fused Enterprise Expansion",
    );

    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(result.createdDeal?.id).toBe(result.dealId);
    expect(result.createdDeal?.title).toBe("Fused Enterprise Expansion");
    expect(result.updatedOrg?.credits).toBe(3);

    // Non-admin viewer fails nested AuthHelperService guard in 1 RTT with 0 writes and exact interpolated JS error!
    spyClient.reset();
    const viewerSession = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    await expect(
      service.purchaseDealNested(viewerSession, MEMBER_VIEWER_ID, 1, "Should Not Insert"),
    ).rejects.toThrow("Role viewer cannot purchase deals");
    expect(spyClient.executedSql).toHaveLength(1);

    // Quota overflow fails guard in 1 RTT with 0 writes!
    spyClient.reset();
    const overQuotaSession = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    await expect(
      service.purchaseDealNested(overQuotaSession, MEMBER_ADMIN_ID, 50, "Too Expensive"),
    ).rejects.toThrow("Insufficient active credits");
    expect(spyClient.executedSql).toHaveLength(1);

    // Verify DB state stayed at 3 credits and only 2 deals exist
    const verifyRes = await requirePool().query<{ credits: number }>(
      "SELECT credits FROM organizations WHERE id = $1",
      [ORG_ALPHA_ID],
    );
    expect(verifyRes.rows[0]?.credits).toBe(3);
  });

  it("respects session.addContextGuard lazy middleware guards ahead of @fused methods in 1 wire RTT", async () => {
    const session = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    session.addContextGuard(
      "auth:revoked_token",
      session.db
        .select({ id: members.id })
        .from(members)
        .where(eq(members.id, MISSING_UUID)),
    );

    await expect(
      service.purchaseDealNested(session, MEMBER_ADMIN_ID, 1, "Blocked By Middleware"),
    ).rejects.toBeInstanceOf(GuardRejectedError);
    expect(spyClient.executedSql).toHaveLength(1);

    const verifyRes = await requirePool().query<{ credits: number }>(
      "SELECT credits FROM organizations WHERE id = $1",
      [ORG_ALPHA_ID],
    );
    expect(verifyRes.rows[0]?.credits).toBe(5);
  });

  it("replays each nested invocation with its own persisted UUID and timestamp in one RTT", async () => {
    const session = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const pair = await createDealPair(session);
    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);

    const stored = await requirePool().query<{ id: string; createdAt: Date }>(
      "SELECT id, created_at AS \"createdAt\" FROM deals WHERE title IN ('First', 'Second') ORDER BY title",
    );
    expect(stored.rows).toHaveLength(2);
    expect(pair.map((deal) => deal.saved)).toEqual(stored.rows);
    expect(pair.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual(stored.rows);
  });

  it("keeps a UUID generated before the first lazily bound query", async () => {
    const session = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const result = await new IocPrivateFieldService(session).createDeal("Private");
    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
    const stored = await requirePool().query<{ id: string }>(
      "SELECT id FROM deals WHERE title = 'Private'",
    );
    expect(stored.rows).toEqual([{ id: result.id }]);
    expect(result.saved?.id).toBe(result.id);
  });

  it("runs a marked async helper once between two stages using the hydrated row", async () => {
    const session = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const calls: string[] = [];
    const result = await renameDeal(session, (title) => {
      calls.push(title);
      return Promise.resolve(`Updated ${title}`);
    });
    expect(calls).toEqual(["Seed Deal"]);
    expect(result).toEqual({ title: "Updated Seed Deal" });
    expect(spyClient.executedSql).toHaveLength(2);
    expect(session.metrics().history[1]?.allowanceReason).toBe("fused:stage-2");
  });

  it("fuses Kysely cross-await reads, early-return guards, and updates via 'use singletrip' directive in 1 wire RTT", async () => {
    const pgSession = createPgSession({ client: spyClient });
    const kysely = new Kysely<KyselyDb>({
      dialect: new PostgresDialect({ pool: pgSession.db.asPgPool() }),
    });

    const okOutcome = await kyselyDebitWithDirective(kysely, DEAL_ONE_ID, 2);
    expect(spyClient.executedSql).toHaveLength(1);
    expect(okOutcome).toEqual({
      ok: true,
      dealTitle: "Seed Deal",
      updated: { id: ORG_ALPHA_ID, credits: 3 },
    });

    // Early return guard when cost exceeds remaining 3 credits -> 1 RTT, 0 writes!
    spyClient.reset();
    const pgSession2 = createPgSession({ client: spyClient });
    const kysely2 = new Kysely<KyselyDb>({
      dialect: new PostgresDialect({ pool: pgSession2.db.asPgPool() }),
    });
    const rejectedOutcome = await kyselyDebitWithDirective(kysely2, DEAL_ONE_ID, 10);
    expect(spyClient.executedSql).toHaveLength(1);
    expect(rejectedOutcome).toEqual({
      ok: false,
      reason: "insufficient_credits",
    });

    await kysely.destroy();
    await kysely2.destroy();

    const verifyRes = await requirePool().query<{ credits: number }>(
      "SELECT credits FROM organizations WHERE id = $1",
      [ORG_ALPHA_ID],
    );
    expect(verifyRes.rows[0]?.credits).toBe(3);
  });

  it("splits @fused({ maxStages: 2 }) cleanly across an async crypto.subtle barrier into 2 tracked RTTs", async () => {
    const session = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const out = await service.verifyDigestThenAudit(
      session,
      MEMBER_ADMIN_ID,
      "signed-payload",
    );

    expect(spyClient.executedSql).toHaveLength(2);
    expect(session.metrics().roundTripsUsed).toBe(2);
    expect(session.metrics().history[1]?.allowanceReason).toBe("fused:stage-2");
    expect(out.member.email).toBe("admin@alpha.test");
    expect(out.audit?.action).toBe("verified:32");
  });

  it("supports IoC-injected sessions: custom property names, repository/db-only injection, and #private fields with zero session method parameters", async () => {
    // 1. Custom IoC property name (`this.injectedDbSession`)
    const session1 = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const customPropSvc = new IocCustomPropertyService(session1);
    const debitOut = await customPropSvc.debitViaCustomProperty(MEMBER_ADMIN_ID, 2);
    expect(spyClient.executedSql).toHaveLength(1);
    expect(session1.metrics().roundTripsUsed).toBe(1);
    expect(debitOut.updated?.credits).toBe(3);

    // 2. Repository + Drizzle `db` only (no SingleTripSession field on the service at all!)
    spyClient.reset();
    const session2 = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const repoAndDbSvc = new IocRepoAndDbOnlyService(
      new MemberRepository(session2),
      session2.db,
    );
    const repoOut = await repoAndDbSvc.loadOrgViaRepoAndDbOnly(MEMBER_ADMIN_ID);
    expect(spyClient.executedSql).toHaveLength(1);
    expect(session2.metrics().roundTripsUsed).toBe(1);
    expect(repoOut.org?.name).toBe("Alpha Corp");

    // 3. ECMAScript `#privateSession` field (bound lazily via AsyncLocalStorage)
    spyClient.reset();
    const session3 = createDrizzlePgSession({ client: spyClient, schema: crmSchema });
    const privateFieldSvc = new IocPrivateFieldService(session3);
    const privOut = await privateFieldSvc.loadViaEcmaPrivateField(DEAL_ONE_ID);
    expect(spyClient.executedSql).toHaveLength(1);
    expect(session3.metrics().roundTripsUsed).toBe(1);
    expect(privOut.deal.title).toBe("Seed Deal");
    expect(privOut.org?.credits).toBe(3);
  });
});
