import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createDrizzlePgSession } from "../../src/orm/drizzle/index.ts";
import { DealRepository, OrganizationRepository } from "../fixtures/crm-repositories.ts";
import { CRM_DDL, crmSchema, members, organizations } from "../fixtures/crm-schema.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const ORG_ALPHA_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEMBER_VIEWER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("Non-lazy (eager) auth via verifyContextGuards (Docker)", () => {
  const { requirePool } = usePostgres(CRM_DDL);
  let spyClient: RecordingPgClient;

  beforeEach(async () => {
    const activePool = requirePool();
    await activePool.query(
      "TRUNCATE TABLE audit_logs, deals, members, organizations RESTART IDENTITY CASCADE",
    );
    await activePool.query(
      `INSERT INTO organizations (id, name, credits, revenue_cents, metadata, active)
       VALUES ($1, 'Alpha Corp', 5, 10000, '{"tier":"enterprise","region":"eu-central-1"}'::jsonb, true)`,
      [ORG_ALPHA_ID],
    );
    await activePool.query(
      `INSERT INTO members (id, org_id, email, role)
       VALUES
         ($1, $3, 'admin@alpha.test', 'admin'),
         ($2, $3, 'viewer@alpha.test', 'viewer')`,
      [MEMBER_ADMIN_ID, MEMBER_VIEWER_ID, ORG_ALPHA_ID],
    );
    spyClient = new RecordingPgClient(activePool);
  });

  it("verifies multiple auth guards + loads viewer context in 1 upfront RTT before non-DB external work", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const orgRepo = new OrganizationRepository(session);

    session.addContextGuard(
      "auth:org_active",
      session.db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, ORG_ALPHA_ID), eq(organizations.active, true))),
    );
    session.addContextGuard(
      "auth:workspace_admin",
      session.db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, MEMBER_ADMIN_ID), eq(members.role, "admin"))),
    );

    const auth = await session.verifyContextGuards({
      load: () => orgRepo.findById(ORG_ALPHA_ID),
    });

    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().roundTripsUsed).toBe(1);
    expect(session.metrics().statementsExecuted).toBe(3);
    expect(auth.ok).toBe(true);
    if (auth.ok) {
      expect(auth.data?.name).toBe("Alpha Corp");
    }
  });

  it("blocks unauthorized requests in 1 upfront RTT without expanding follow-up budget", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });

    session.addContextGuard(
      "auth:workspace_admin",
      session.db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, MEMBER_VIEWER_ID), eq(members.role, "admin"))),
    );

    let externalSideEffectTriggered = false;
    const auth = await session.verifyContextGuards({
      followUpBudget: {
        additionalTrips: 1,
        reason: "should-not-grant-when-auth-fails",
      },
    });

    if (auth.ok) {
      externalSideEffectTriggered = true;
    }

    expect(externalSideEffectTriggered).toBe(false);
    expect(spyClient.executedSql).toHaveLength(1);
    expect(session.metrics().maxRoundTrips).toBe(1);
    expect(auth).toEqual({
      ok: false,
      failedGuards: ["auth:workspace_admin"],
    });
  });

  it("supports eager auth -> external side effect -> follow-up mutation without duplicating verified guards (unless retainGuardsForFollowUp is set)", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const dealRepo = new DealRepository(session);

    session.addContextGuard(
      "auth:workspace_admin",
      session.db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, MEMBER_ADMIN_ID), eq(members.role, "admin"))),
    );

    const auth = await session.verifyContextGuards({
      followUpBudget: {
        additionalTrips: 1,
        reason: "pre-llm-stream-then-record-audit",
      },
    });
    expect(auth.ok).toBe(true);
    expect(spyClient.executedSql).toHaveLength(1);

    const mutation = await session.mutate({
      steps: {
        audit: dealRepo.recordAuditStep({
          orgId: ORG_ALPHA_ID,
          actorId: MEMBER_ADMIN_ID,
          action: "ai.stream_completed",
        }),
      },
    });

    expect(mutation.ok).toBe(true);
    expect(spyClient.executedSql).toHaveLength(2);
    expect(spyClient.executedSql[1]).not.toContain("_st_g0");
    expect(session.metrics().history[1]?.allowanceReason).toBe(
      "pre-llm-stream-then-record-audit",
    );

    // Also verify retainGuardsForFollowUp: true re-checks context guards on the follow-up CTE
    spyClient.reset();
    const strictSession = createDrizzlePgSession({
      client: spyClient,
      schema: crmSchema,
    });
    const strictDealRepo = new DealRepository(strictSession);
    strictSession.addContextGuard(
      "auth:workspace_admin",
      strictSession.db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, MEMBER_ADMIN_ID), eq(members.role, "admin"))),
    );

    await strictSession.verifyContextGuards({
      retainGuardsForFollowUp: true,
      followUpBudget: {
        additionalTrips: 1,
        reason: "strict-toctou-recheck-after-external-io",
      },
    });
    await strictSession.mutate({
      steps: {
        audit: strictDealRepo.recordAuditStep({
          orgId: ORG_ALPHA_ID,
          actorId: MEMBER_ADMIN_ID,
          action: "ai.strict_completed",
        }),
      },
    });

    expect(spyClient.executedSql).toHaveLength(2);
    expect(spyClient.executedSql[1]).toContain("_st_g0");
  });
});
