import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  adaptNodePgPool,
  createPgSession,
  injectPgWriteGuardPredicate,
  pgSql,
} from "../../src/connectors/pg/index.ts";
import type { PgDriverClient, PgQueryConfig } from "../../src/connectors/pg/index.ts";
import { UnfusableBarrierError, fused, generateUuidV7 } from "../../src/index.ts";
import {
  DrizzleSchemaMetadataProvider,
  createDrizzlePgSession,
  withDrizzle,
} from "../../src/orm/drizzle/index.ts";
import type { DrizzlePgSession } from "../../src/orm/drizzle/index.ts";
import { MemberRepository } from "../fixtures/crm-repositories.ts";
import {
  CRM_DDL,
  crmSchema,
  deals,
  members,
  organizations,
} from "../fixtures/crm-schema.ts";
import type { OrgMetadata } from "../fixtures/crm-schema.ts";

type CrmSession = DrizzlePgSession<typeof crmSchema>;

interface KyselyEdgeDb {
  readonly organizations: {
    readonly id: string;
    readonly name: string;
    readonly credits: number;
    readonly revenue_cents: string;
    readonly metadata: OrgMetadata;
    readonly active: boolean;
    readonly created_at: Date | string;
  };
  readonly members: {
    readonly id: string;
    readonly org_id: string;
    readonly email: string;
    readonly role: string;
  };
}

class SpyPgDriver implements PgDriverClient {
  public readonly queries: {
    readonly text: string;
    readonly values: readonly unknown[];
  }[] = [];
  private readonly inner: PgDriverClient;

  public constructor(inner: PgDriverClient) {
    this.inner = inner;
  }

  public reset(): void {
    this.queries.length = 0;
  }

  public query(config: PgQueryConfig) {
    this.queries.push({
      text: config.text,
      values: config.values ?? [],
    });
    return this.inner.query(config);
  }
}

const ORG_ALPHA_ID = "01950000-0000-7000-8000-00000000e001";
const ORG_BETA_ID = "01950000-0000-7000-8000-00000000e002";
const ORG_MISSING_ID = "01950000-0000-7000-8000-00000000e999";
const ADMIN_ID = "01950000-0000-7000-8000-00000000e010";
const VIEWER_ID = "01950000-0000-7000-8000-00000000e011";
const DEAL_A_ID = "01950000-0000-7000-8000-00000000e020";
const DEAL_B_ID = "01950000-0000-7000-8000-00000000e021";
const HUGE_REVENUE = 9007199254740999n; // > Number.MAX_SAFE_INTEGER (2^53 - 1)

function formatOrgHeader(org: {
  readonly name: string;
  readonly metadata: OrgMetadata;
}): { readonly upperName: string; readonly regionTag: string } {
  return {
    upperName: org.name.toUpperCase(),
    regionTag: `${org.metadata.tier}:${org.metadata.region}`,
  };
}

@fused
class ConservativeEdgeFusedService {
  public syncFormatCents(cents: number): string {
    return `$${(cents / 100).toFixed(2)}`;
  }

  public pureUtilityFee(cents: number): Promise<number> {
    const fee = Math.round(cents * 0.025);
    return Promise.resolve(cents + fee);
  }

  public async summarizeOrgWithPostAwaitJs(
    session: CrmSession,
    memberId: string,
  ): Promise<{
    readonly upperName: string;
    readonly regionTag: string;
    readonly totalAmountCents: number;
    readonly highValueTitles: readonly string[];
  } | null> {
    const memberRepo = new MemberRepository(session);
    const member = await memberRepo.findById(memberId);
    if (!member) {
      return null;
    }

    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, member.orgId),
    });
    if (!org) {
      return null;
    }

    const orgDeals = await session.db.select().from(deals).where(eq(deals.orgId, org.id));

    // Everything below runs ONLY on hydrated replay thanks to automatic post-capture cutoff:
    const { upperName, regionTag } = formatOrgHeader(org);
    let totalAmountCents = 0;
    for (const deal of orgDeals) {
      totalAmountCents += deal.amountCents;
    }
    const highValueTitles = orgDeals
      .filter((d) => d.amountCents >= 5_000)
      .map((d) => d.title.toUpperCase());

    return { upperName, regionTag, totalAmountCents, highValueTitles };
  }

  public async mutateWithDeepJsonbAndInListGuards(
    session: CrmSession,
    actorId: string,
    title: string,
  ) {
    const memberRepo = new MemberRepository(session);
    const member = await memberRepo.findById(actorId);
    if (!member || !["admin", "owner"].includes(member.role)) {
      throw new Error(`Role denied: ${member?.role ?? "missing"}`);
    }

    const org = await session.db.query.organizations.findFirst({
      where: eq(organizations.id, member.orgId),
    });
    if (org?.metadata.tier !== "enterprise") {
      throw new Error(`Enterprise tier required (got ${org?.metadata.tier ?? "none"})`);
    }

    const id = generateUuidV7();
    const [created] = await session.db
      .insert(deals)
      .values({
        id,
        orgId: org.id,
        ownerId: member.id,
        title,
        amountCents: 12_500,
      })
      .returning();

    return created;
  }

  public async unsafeJsStringCoercionIntoSql(session: CrmSession, actorId: string) {
    const memberRepo = new MemberRepository(session);
    const member = await memberRepo.findById(actorId);
    if (!member) {
      return [];
    }
    const coercedTitle = `deal_${member.orgId}`;
    return session.db.select().from(deals).where(eq(deals.title, coercedTitle));
  }

  public async unsafeJsMethodCallIntoSql(session: CrmSession, actorId: string) {
    const memberRepo = new MemberRepository(session);
    const member = await memberRepo.findById(actorId);
    if (!member) {
      return [];
    }
    const transformedEmail = member.email.toLowerCase();
    return session.db.select().from(members).where(eq(members.email, transformedEmail));
  }
}

describe("Conservative Fallbacks & Edge Cases Integration (Docker PostgreSQL 16)", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let pool: pg.Pool | undefined;
  let spyClient: SpyPgDriver;

  function requirePool(): pg.Pool {
    if (!pool) {
      throw new Error("PostgreSQL pool not initialized");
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
    spyClient = new SpyPgDriver(adaptNodePgPool(createdPool));

    await createdPool.query(CRM_DDL);
    await createdPool.query(`
      CREATE SEQUENCE IF NOT EXISTS edge_counter_seq START 1;

      CREATE TABLE IF NOT EXISTS default_audit_ticks (
        id SERIAL PRIMARY KEY,
        tag TEXT NOT NULL DEFAULT 'auto-generated',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS deal_org_rollups (
        org_id UUID PRIMARY KEY,
        deal_count INTEGER NOT NULL
      );
    `);

    await createdPool.query(
      `INSERT INTO organizations (id, name, credits, revenue_cents, metadata, active)
       VALUES
         ($1, 'Alpha Enterprise', 50, $3, '{"tier":"enterprise","region":"eu-central"}'::jsonb, TRUE),
         ($2, 'Beta Starter', 10, 4200, '{"tier":"starter","region":"us-east"}'::jsonb, TRUE)`,
      [ORG_ALPHA_ID, ORG_BETA_ID, String(HUGE_REVENUE)],
    );
    await createdPool.query(
      `INSERT INTO members (id, org_id, email, role)
       VALUES
         ($1, $3, 'admin@alpha.test', 'admin'),
         ($2, $4, 'viewer@beta.test', 'viewer')`,
      [ADMIN_ID, VIEWER_ID, ORG_ALPHA_ID, ORG_BETA_ID],
    );
    await createdPool.query(
      `INSERT INTO deals (id, org_id, owner_id, title, amount_cents)
       VALUES
         ($1, $3, $4, 'Enterprise License', 9500),
         ($2, $3, $4, 'Support Addon', 2500)`,
      [DEAL_A_ID, DEAL_B_ID, ORG_ALPHA_ID, ADMIN_ID],
    );
  }, 120_000);

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
    if (container) {
      await container.stop();
    }
  });

  beforeEach(() => {
    spyClient.reset();
  });

  it("Pass 3 coalesces heterogeneous Drizzle + Kysely + raw pg PK lookups across jsonb, 64-bit bigint, timestamptz, and missing PKs without decoder corruption", async () => {
    const pgSession = createPgSession({
      client: spyClient,
      sessionOptions: {
        schemaMetadata: new DrizzleSchemaMetadataProvider(crmSchema),
      },
    });
    const drizzleSession = withDrizzle(pgSession, { schema: crmSchema });
    const kysely = new Kysely<KyselyEdgeDb>({
      dialect: new PostgresDialect({ pool: pgSession.db.asPgPool() }),
    });

    const [drizzleAlpha, kyselyAlphaMeta, rawBeta, kyselyMissing] = await Promise.all([
      drizzleSession.db
        .select({
          id: organizations.id,
          revenueCents: organizations.revenueCents,
          metadata: organizations.metadata,
          createdAt: organizations.createdAt,
        })
        .from(organizations)
        .where(eq(organizations.id, ORG_ALPHA_ID)),

      kysely
        .selectFrom("organizations")
        .select(["id", "name", "metadata", "revenue_cents"])
        .where("id", "=", ORG_ALPHA_ID)
        .executeTakeFirst(),

      pgSession.db.query<{
        readonly id: string;
        readonly metadata: OrgMetadata;
        readonly credits: number;
      }>('SELECT "id", "metadata", "credits" FROM "organizations" WHERE "id" = $1', [
        ORG_BETA_ID,
      ]),

      kysely
        .selectFrom("organizations")
        .select(["id", "name"])
        .where("id", "=", ORG_MISSING_ID)
        .executeTakeFirst(),
    ]);

    expect(spyClient.queries).toHaveLength(1);
    expect(spyClient.queries[0]?.text).toContain('WHERE "organizations"."id" = ANY($1)');

    // Drizzle receives native BigInt (> 2^53), parsed JSONB object, and Date instance:
    expect(drizzleAlpha[0]?.revenueCents).toBe(HUGE_REVENUE);
    expect(drizzleAlpha[0]?.metadata).toEqual({
      tier: "enterprise",
      region: "eu-central",
    });
    expect(drizzleAlpha[0]?.createdAt).toBeInstanceOf(Date);

    // Kysely & raw pg ALSO receive parsed JSONB objects (NOT raw JSON strings!) and exact 64-bit string:
    expect(kyselyAlphaMeta).toEqual({
      id: ORG_ALPHA_ID,
      name: "Alpha Enterprise",
      metadata: { tier: "enterprise", region: "eu-central" },
      revenue_cents: String(HUGE_REVENUE),
    });
    expect(rawBeta.rows[0]).toEqual({
      id: ORG_BETA_ID,
      metadata: { tier: "starter", region: "us-east" },
      credits: 10,
    });
    expect(kyselyMissing).toBeUndefined();
  });

  it("conservatively executes complex SQL (DISTINCT, LOWER, OR, ORDER BY, dollar-quotes, comments, nextval) in 1 RTT without corrupting results", async () => {
    await requirePool().query("ALTER SEQUENCE edge_counter_seq RESTART WITH 1");
    const pgSession = createPgSession({
      client: spyClient,
      sessionOptions: {
        schemaMetadata: new DrizzleSchemaMetadataProvider(crmSchema),
      },
    });

    const [distinctRoles, complexExpr, litNoteA, litNoteB, seqFirst, seqSecond] =
      await Promise.all([
        pgSession.db.query<{ readonly role: string }>(
          'SELECT DISTINCT "role" FROM "members" ORDER BY "role" ASC',
        ),
        pgSession.db.query<{ readonly upper_email: string; readonly dq: string }>(
          `SELECT UPPER("email") AS "upper_email", $$JOIN WHERE RETURNING$$ AS "dq"
           FROM "members"
           WHERE "id" = $1 OR "role" = $2
           ORDER BY "email" ASC`,
          [ADMIN_ID, "viewer"],
        ),
        pgSession.db.query<{ readonly id: string; readonly note: string }>(
          `-- comment with don't apostrophe and fake random()
           SELECT "id", 'literal random() text' AS "note" FROM "organizations" WHERE "id" = $1`,
          [ORG_ALPHA_ID],
        ),
        pgSession.db.query<{ readonly id: string; readonly note: string }>(
          `SELECT "id", 'literal random() text' AS "note" FROM "organizations" WHERE "id" = $1; ;`,
          [ORG_ALPHA_ID],
        ),
        pgSession.db.query<{ readonly val: number }>(
          "SELECT nextval('edge_counter_seq')::int AS \"val\"",
        ),
        pgSession.db.query<{ readonly val: number }>(
          "SELECT nextval('edge_counter_seq')::int AS \"val\"",
        ),
      ]);

    expect(spyClient.queries).toHaveLength(1);
    expect(distinctRoles.rows).toEqual([{ role: "admin" }, { role: "viewer" }]);
    expect(complexExpr.rows).toEqual([
      { upper_email: "ADMIN@ALPHA.TEST", dq: "JOIN WHERE RETURNING" },
      { upper_email: "VIEWER@BETA.TEST", dq: "JOIN WHERE RETURNING" },
    ]);
    // Literal `'literal random() text'` queries WERE safely deduplicated (1 deduplicated statement):
    expect(litNoteA.rows[0]?.note).toBe("literal random() text");
    expect(litNoteB.rows[0]?.note).toBe("literal random() text");
    expect(pgSession.metrics().deduplicatedStatements).toBe(1);
    // Real volatile `nextval(...)` queries were NEVER deduplicated, producing 1 and 2:
    expect(seqFirst.rows[0]?.val).toBe(1);
    expect(seqSecond.rows[0]?.val).toBe(2);
  });

  it("Pass 2 conservatively falls back when guard checks an unprojected column, and reuses when projected under an alias", async () => {
    // 1. Unprojected `role` column -> Pass 2 bails out safely, still evaluates guard accurately in 1 RTT!
    const fallbackSession = createPgSession({ client: spyClient });
    const denied = await fallbackSession.readWithGuards(
      {
        mustBeAdmin: pgSql`SELECT 1 FROM "members" WHERE "id" = ${VIEWER_ID} AND "role" = ${"admin"}`,
      },
      async () => {
        const res = await fallbackSession.db.query<{
          readonly id: string;
          readonly email: string;
        }>('SELECT "id", "email" FROM "members" WHERE "id" = $1 LIMIT 1', [VIEWER_ID]);
        return res.rows[0];
      },
    );
    expect(spyClient.queries).toHaveLength(1);
    expect(spyClient.queries[0]?.text).not.toContain("_st_shared_r");
    expect(denied).toEqual({ ok: false, failedGuards: ["mustBeAdmin"] });

    // 2. Projected as alias `"member_role"` with `SELECT 1` guard -> Pass 2 reuses 1-row CTE!
    spyClient.reset();
    const reuseSession = createPgSession({ client: spyClient });
    const allowed = await reuseSession.readWithGuards(
      {
        mustBeAdmin: pgSql`SELECT 1 FROM "members" WHERE "id" = ${ADMIN_ID} AND "role" = ${"admin"}`,
      },
      async () => {
        const res = await reuseSession.db.query<{
          readonly id: string;
          readonly member_role: string;
        }>(
          'SELECT "id", "role" AS "member_role" FROM "members" WHERE "id" = $1 LIMIT 1',
          [ADMIN_ID],
        );
        return res.rows[0];
      },
    );
    expect(spyClient.queries).toHaveLength(1);
    expect(spyClient.queries[0]?.text).toContain('WITH "_st_shared_r1" AS');
    expect(spyClient.queries[0]?.text).toContain('"_st_shared_r1"."member_role" = $2');
    expect(allowed).toEqual({
      ok: true,
      data: { id: ADMIN_ID, member_role: "admin" },
    });
  });

  it("executes guarded DEFAULT VALUES and complex INSERT...SELECT...GROUP BY...ON CONFLICT mutations atomically on PostgreSQL 16", async () => {
    await requirePool().query("TRUNCATE default_audit_ticks, deal_org_rollups");

    const defaultValuesSql =
      'INSERT INTO "default_audit_ticks" DEFAULT VALUES RETURNING "id", "tag"';
    const rollupSelectSql = `
      INSERT INTO "deal_org_rollups" ("org_id", "deal_count")
      SELECT "org_id", count(*)::int FROM "deals" GROUP BY "org_id"
      ON CONFLICT ("org_id") DO UPDATE SET "deal_count" = EXCLUDED."deal_count"
      RETURNING "org_id", "deal_count"
    `;

    // 1. Failing guard on DEFAULT VALUES -> 0 rows inserted, 0 NOT NULL errors!
    const failPg = createPgSession({ client: spyClient });
    const failDefault = await failPg.mutate({
      guards: {
        neverPasses: pgSql`SELECT 1 FROM "organizations" WHERE "id" = ${ORG_MISSING_ID}`,
      },
      steps: {
        tick: failPg.step.raw<{ readonly id: number; readonly tag: string }>({
          kind: "insert",
          unguarded: { sql: defaultValuesSql, params: [] },
          guarded: (guardSql) => ({
            sql: injectPgWriteGuardPredicate(defaultValuesSql, guardSql),
            params: [],
          }),
        }),
      },
    });
    expect(failDefault).toEqual({ ok: false, failedGuards: ["neverPasses"] });
    const countAfterFail = await requirePool().query<{ readonly cnt: number }>(
      'SELECT count(*)::int AS "cnt" FROM "default_audit_ticks"',
    );
    expect(countAfterFail.rows[0]?.cnt).toBe(0);

    // 2. Passing guard on DEFAULT VALUES + complex INSERT...SELECT...GROUP BY...ON CONFLICT!
    spyClient.reset();
    const passPg = createPgSession({ client: spyClient });
    const passRollup = await passPg.mutate({
      guards: {
        alphaExists: pgSql`SELECT 1 FROM "organizations" WHERE "id" = ${ORG_ALPHA_ID}`,
      },
      steps: {
        tick: passPg.step.raw<{ readonly id: number; readonly tag: string }>({
          kind: "insert",
          unguarded: { sql: defaultValuesSql, params: [] },
          guarded: (guardSql) => ({
            sql: injectPgWriteGuardPredicate(defaultValuesSql, guardSql),
            params: [],
          }),
        }),
        rollup: passPg.step.raw<{ readonly org_id: string; readonly deal_count: number }>(
          {
            kind: "insert",
            unguarded: { sql: rollupSelectSql, params: [] },
            guarded: (guardSql) => ({
              sql: injectPgWriteGuardPredicate(rollupSelectSql, guardSql),
              params: [],
            }),
          },
        ),
      },
    });

    expect(spyClient.queries).toHaveLength(1);
    expect(passRollup.ok).toBe(true);
    if (passRollup.ok) {
      expect(passRollup.results.tick[0]?.tag).toBe("auto-generated");
      expect(passRollup.results.rollup).toEqual([
        { org_id: ORG_ALPHA_ID, deal_count: 2 },
      ]);
    }
  });

  it("supports 0-await helpers, post-await JS loops/destructuring, deep JSONB guards, and blocks tainted JS coercions with 0 wire queries", async () => {
    const service = new ConservativeEdgeFusedService();

    // 1. 0-await async method & sync method on @fused class require NO session and emit 0 queries:
    expect(service.syncFormatCents(1250)).toBe("$12.50");
    expect(await service.pureUtilityFee(1000)).toBe(1025);
    expect(spyClient.queries).toHaveLength(0);

    // 2. Post-await destructuring, for-loop, .filter(), and .toUpperCase() execute cleanly in 1 RTT:
    const summarySession = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const summary = await service.summarizeOrgWithPostAwaitJs(summarySession, ADMIN_ID);
    expect(spyClient.queries).toHaveLength(1);
    expect(summary).toEqual({
      upperName: "ALPHA ENTERPRISE",
      regionTag: "enterprise:eu-central",
      totalAmountCents: 12_000,
      highValueTitles: ["ENTERPRISE LICENSE"],
    });

    // 3. Deep JSONB guard (`org.metadata.tier !== "enterprise"`) + `includes` guard blocks starter org in 1 RTT with 0 writes:
    spyClient.reset();
    const betaAdminId = generateUuidV7();
    await requirePool().query(
      `INSERT INTO members (id, org_id, email, role) VALUES ($1, $2, 'boss@beta.test', 'owner')`,
      [betaAdminId, ORG_BETA_ID],
    );
    const deniedSession = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    await expect(
      service.mutateWithDeepJsonbAndInListGuards(
        deniedSession,
        betaAdminId,
        "Blocked Deal",
      ),
    ).rejects.toThrow("Enterprise tier required (got starter)");
    expect(spyClient.queries).toHaveLength(1);

    // Passing deep JSONB guard commits in 1 RTT:
    spyClient.reset();
    const allowedSession = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const created = await service.mutateWithDeepJsonbAndInListGuards(
      allowedSession,
      ADMIN_ID,
      "Approved Enterprise Deal",
    );
    expect(spyClient.queries).toHaveLength(1);
    expect(created?.title).toBe("Approved Enterprise Deal");

    // 4. Tainted JS string coercion or .toLowerCase() passed into downstream SQL throws UnfusableBarrierError with 0 wire queries!
    spyClient.reset();
    const taintSessionA = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    await expect(
      service.unsafeJsStringCoercionIntoSql(taintSessionA, ADMIN_ID),
    ).rejects.toThrow(UnfusableBarrierError);
    expect(spyClient.queries).toHaveLength(0);

    const taintSessionB = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    await expect(
      service.unsafeJsMethodCallIntoSql(taintSessionB, ADMIN_ID),
    ).rejects.toThrow(UnfusableBarrierError);
    expect(spyClient.queries).toHaveLength(0);
  });
});
