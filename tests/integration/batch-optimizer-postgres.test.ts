import { and, eq, sql } from "drizzle-orm";
import { foreignKey, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { Kysely, PostgresDialect } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import {
  adaptNodePgPool,
  createPgSession,
  introspectPgSchemaMetadata,
} from "../../src/connectors/pg/index.ts";
import { fused } from "../../src/index.ts";
import { createDrizzlePgSession, withDrizzle } from "../../src/orm/drizzle/index.ts";
import type { DrizzlePgSession } from "singletrip/drizzle";
import {
  CRM_DDL,
  crmSchema,
  deals,
  members,
  organizations,
} from "../fixtures/crm-schema.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

const partitionedDealEvents = pgTable(
  "partitioned_deal_events",
  {
    orgId: uuid("org_id").notNull(),
    dealId: uuid("deal_id").notNull(),
    id: uuid("id").notNull(),
    eventType: text("event_type").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.id] }),
    foreignKey({
      columns: [table.orgId, table.dealId],
      foreignColumns: [deals.orgId, deals.id],
    }),
  ],
);

const optimizerSchema = {
  ...crmSchema,
  partitionedDealEvents,
};

type OptimizerDrizzleSession = DrizzlePgSession<typeof optimizerSchema>;

const PARTITIONED_DDL = `
  CREATE UNIQUE INDEX IF NOT EXISTS deals_org_id_id_uq ON deals (org_id, id);

  CREATE TABLE IF NOT EXISTS partitioned_deal_events (
    org_id UUID NOT NULL,
    deal_id UUID NOT NULL,
    id UUID NOT NULL,
    event_type TEXT NOT NULL,
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, deal_id) REFERENCES deals (org_id, id) ON DELETE CASCADE
  ) PARTITION BY HASH (org_id);

  CREATE TABLE IF NOT EXISTS partitioned_deal_events_p0
    PARTITION OF partitioned_deal_events FOR VALUES WITH (MODULUS 4, REMAINDER 0);
  CREATE TABLE IF NOT EXISTS partitioned_deal_events_p1
    PARTITION OF partitioned_deal_events FOR VALUES WITH (MODULUS 4, REMAINDER 1);
  CREATE TABLE IF NOT EXISTS partitioned_deal_events_p2
    PARTITION OF partitioned_deal_events FOR VALUES WITH (MODULUS 4, REMAINDER 2);
  CREATE TABLE IF NOT EXISTS partitioned_deal_events_p3
    PARTITION OF partitioned_deal_events FOR VALUES WITH (MODULUS 4, REMAINDER 3);
`;

interface ExplainPlanNode {
  readonly "Node Type"?: string;
  readonly "Relation Name"?: string;
  readonly "Actual Loops"?: number;
  readonly Plans?: readonly ExplainPlanNode[];
}

function countRelationScansInPlan(
  node: ExplainPlanNode | undefined,
  relationPrefix: string,
  exactMatch: boolean,
): number {
  if (!node) {
    return 0;
  }
  const rel = node["Relation Name"] ?? "";
  const matches = exactMatch ? rel === relationPrefix : rel.startsWith(relationPrefix);
  const executed = (node["Actual Loops"] ?? 1) > 0;
  let count = matches && executed ? 1 : 0;
  for (const child of node.Plans ?? []) {
    count += countRelationScansInPlan(child, relationPrefix, exactMatch);
  }
  return count;
}

interface KyselyPartitionedDb {
  organizations: {
    id: string;
    name: string;
    credits: number;
  };
  members: {
    id: string;
    org_id: string;
    email: string;
    role: string;
  };
  deals: {
    id: string;
    org_id: string;
    title: string;
  };
  partitioned_deal_events: {
    org_id: string;
    deal_id: string;
    id: string;
    event_type: string;
  };
}

async function kyselyLoadPartitionedEvents(
  kysely: Kysely<KyselyPartitionedDb>,
  orgId: string,
  dealId: string,
) {
  "use singletrip";
  const deal = await kysely
    .selectFrom("deals")
    .select(["id", "org_id", "title"])
    .where("org_id", "=", orgId)
    .where("id", "=", dealId)
    .executeTakeFirst();
  if (!deal) {
    throw new Error("Missing deal");
  }
  const events = await kysely
    .selectFrom("partitioned_deal_events")
    .select(["id", "event_type"])
    .where("deal_id", "=", deal.id)
    .execute();
  return { deal, events };
}

class PartitionedDealInspector {
  @fused
  public async loadDealAndPartitionedEvents(
    session: OptimizerDrizzleSession,
    orgId: string,
    dealId: string,
  ) {
    const [deal] = await session.db
      .select()
      .from(deals)
      .where(and(eq(deals.orgId, orgId), eq(deals.id, dealId)));
    if (!deal) {
      throw new Error("Deal missing");
    }

    // Only filters by `deal.id` — Pass 4 automatically pushes `org_id = orgId` across the CTE!
    const events = await session.db
      .select()
      .from(partitionedDealEvents)
      .where(eq(partitionedDealEvents.dealId, deal.id));

    return { deal, events };
  }
}

const ORG_ALPHA_ID = "11111111-1111-4111-8111-111111111111";
const ORG_BETA_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DEAL_ONE_ID = "dddddddd-1111-4111-8111-111111111111";
const EVENT_ONE_ID = "eeeeeeee-1111-4111-8111-111111111111";

describe("Batch & CTE Query Optimizer Integration (Docker PostgreSQL 16 + EXPLAIN ANALYZE)", () => {
  const { requirePool } = usePostgres(CRM_DDL, PARTITIONED_DDL);
  let spyClient: RecordingPgClient;
  const inspector = new PartitionedDealInspector();

  beforeEach(async () => {
    const db = requirePool();
    await db.query(
      "TRUNCATE TABLE partitioned_deal_events, audit_logs, deals, members, organizations RESTART IDENTITY CASCADE",
    );
    await db.query(
      `INSERT INTO organizations (id, name, credits, revenue_cents, metadata, active)
       VALUES
         ($1, 'Alpha Corp', 5, 100000, '{"tier":"enterprise"}'::jsonb, true),
         ($2, 'Beta Studio', 2, 500, '{"tier":"starter"}'::jsonb, true)`,
      [ORG_ALPHA_ID, ORG_BETA_ID],
    );
    await db.query(
      `INSERT INTO members (id, org_id, email, role)
       VALUES ($1, $2, 'admin@alpha.test', 'admin')`,
      [MEMBER_ADMIN_ID, ORG_ALPHA_ID],
    );
    await db.query(
      `INSERT INTO deals (id, org_id, owner_id, title, amount_cents)
       VALUES ($1, $2, $3, 'Partitioned Deal', 75000)`,
      [DEAL_ONE_ID, ORG_ALPHA_ID, MEMBER_ADMIN_ID],
    );
    await db.query(
      `INSERT INTO partitioned_deal_events (org_id, deal_id, id, event_type)
       VALUES ($1, $2, $3, 'deal.opened')`,
      [ORG_ALPHA_ID, DEAL_ONE_ID, EVENT_ONE_ID],
    );
    spyClient = new RecordingPgClient(db);
  });

  it("Pass 1: collapses 3 identical concurrent reads into 1 plain SQL statement", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: optimizerSchema,
    });

    const [a, b, c] = await Promise.all([
      session.db.select().from(organizations).where(eq(organizations.id, ORG_ALPHA_ID)),
      session.db.select().from(organizations).where(eq(organizations.id, ORG_ALPHA_ID)),
      session.db.select().from(organizations).where(eq(organizations.id, ORG_ALPHA_ID)),
    ]);

    expect(spyClient.queries).toHaveLength(1);
    expect(spyClient.queries[0]?.text).not.toContain("json_each");
    expect(spyClient.queries[0]?.text).toMatch(/^select "id", "name"/iu);
    expect(a[0]?.name).toBe("Alpha Corp");
    expect(b[0]?.name).toBe("Alpha Corp");
    expect(c[0]?.name).toBe("Alpha Corp");
    expect(session.metrics().statementsExecuted).toBe(1);
    expect(session.metrics().logicalStatements).toBe(3);
    expect(session.metrics().deduplicatedStatements).toBe(2);
  });

  it("Pass 1: shares reordered reads across three clients with independent aliases and row modes", async () => {
    const pgSemSession = createPgSession({ client: spyClient });
    const drizzleSem = withDrizzle(pgSemSession, { schema: optimizerSchema });
    const kyselySem = new Kysely<KyselyPartitionedDb>({
      dialect: new PostgresDialect({ pool: pgSemSession.db.asPgPool() }),
    });
    const [drizzleMember, kyselyMember, rawAliasedMember] = await Promise.all([
      drizzleSem.db
        .select({ id: members.id, email: members.email })
        .from(members)
        .where(and(eq(members.orgId, ORG_ALPHA_ID), eq(members.role, "admin")))
        .limit(1),
      kyselySem
        .selectFrom("members")
        .select(["email", "id"])
        .where("role", "=", "admin")
        .where("org_id", "=", ORG_ALPHA_ID)
        .limit(1)
        .executeTakeFirst(),
      pgSemSession.db.query<{ readonly member_email: string; readonly id: string }>(
        "SELECT m.email AS member_email, m.id FROM members AS m WHERE (m.role = $1 AND m.org_id = $2) LIMIT 1;",
        ["admin", ORG_ALPHA_ID],
      ),
    ]);

    expect(spyClient.queries).toHaveLength(1);
    expect(pgSemSession.metrics().logicalStatements).toBe(3);
    expect(pgSemSession.metrics().statementsExecuted).toBe(1);
    expect(pgSemSession.metrics().deduplicatedStatements).toBe(2);
    expect(drizzleMember[0]).toEqual({
      id: MEMBER_ADMIN_ID,
      email: "admin@alpha.test",
    });
    expect(kyselyMember).toEqual({
      email: "admin@alpha.test",
      id: MEMBER_ADMIN_ID,
    });
    expect(rawAliasedMember.rows[0]).toEqual({
      member_email: "admin@alpha.test",
      id: MEMBER_ADMIN_ID,
    });

    await kyselySem.destroy();
  });

  it("Pass 1: executes each volatile expression in a single batch", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: optimizerSchema,
    });
    const [rand1, rand2] = await Promise.all([
      session.db
        .select({ v: sql<string>`gen_random_uuid()::text` })
        .from(organizations)
        .where(eq(organizations.id, ORG_ALPHA_ID)),
      session.db
        .select({ v: sql<string>`gen_random_uuid()::text` })
        .from(organizations)
        .where(eq(organizations.id, ORG_ALPHA_ID)),
    ]);
    expect(spyClient.queries).toHaveLength(1);
    expect(session.metrics().deduplicatedStatements).toBe(0);
    expect(rand1[0]?.v).not.toBe(rand2[0]?.v);
  });

  it("Pass 2: scans 'members' only ONCE in EXPLAIN ANALYZE when readWithGuards checks an auth guard on the same PK row being loaded", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: optimizerSchema,
    });
    session.addContextGuard(
      "auth:admin_member",
      session.db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, MEMBER_ADMIN_ID), eq(members.role, "admin"))),
    );

    const outcome = await session.readWithGuards({}, () =>
      session.db.select().from(members).where(eq(members.id, MEMBER_ADMIN_ID)),
    );
    expect(outcome.ok).toBe(true);
    expect(spyClient.queries).toHaveLength(1);

    const captured = spyClient.queries[0];
    expect(captured?.text).toContain('WITH "_st_shared_r1" AS');

    const explainRes = await requirePool().query<{
      readonly "QUERY PLAN": readonly { readonly Plan: ExplainPlanNode }[];
    }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${captured?.text ?? ""}`, [
      ...(captured?.values ?? []),
    ]);
    const rootPlan = explainRes.rows[0]?.["QUERY PLAN"][0]?.Plan;
    expect(countRelationScansInPlan(rootPlan, "members", true)).toBe(1);
  });

  it("Pass 3: auto-coalesces distinct PK point-lookups with different column subsets into 1 ANY($1) scan without repositories", async () => {
    const session = createDrizzlePgSession({
      client: spyClient,
      schema: optimizerSchema,
    });

    const [alphaNameOnly, betaFinancialsOnly] = await Promise.all([
      session.db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, ORG_ALPHA_ID)),
      session.db
        .select({
          id: organizations.id,
          credits: organizations.credits,
          revenueCents: organizations.revenueCents,
        })
        .from(organizations)
        .where(eq(organizations.id, ORG_BETA_ID)),
    ]);

    expect(spyClient.queries).toHaveLength(1);
    expect(spyClient.queries[0]?.text).toContain('WHERE "organizations"."id" = ANY($1)');
    expect(alphaNameOnly).toEqual([{ id: ORG_ALPHA_ID, name: "Alpha Corp" }]);
    expect(betaFinancialsOnly).toEqual([
      { id: ORG_BETA_ID, credits: 2, revenueCents: 500n },
    ]);
    expect(session.metrics().statementsExecuted).toBe(1);
    expect(session.metrics().logicalStatements).toBe(2);
    expect(session.metrics().deduplicatedStatements).toBe(1);
  });

  it("Pass 4: pushes composite FK org_id across @fused CTE boundaries to prune 3 of 4 PostgreSQL hash partitions in EXPLAIN ANALYZE", async () => {
    // 1. With Pass 4 enabled (default): scans ONLY 1 of 4 hash partitions!
    const optimizedSession = createDrizzlePgSession({
      client: spyClient,
      schema: optimizerSchema,
    });
    const res = await inspector.loadDealAndPartitionedEvents(
      optimizedSession,
      ORG_ALPHA_ID,
      DEAL_ONE_ID,
    );
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.eventType).toBe("deal.opened");
    expect(spyClient.queries).toHaveLength(1);

    const optimizedQuery = spyClient.queries[0];
    const optExplain = await requirePool().query<{
      readonly "QUERY PLAN": readonly { readonly Plan: ExplainPlanNode }[];
    }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${optimizedQuery?.text ?? ""}`, [
      ...(optimizedQuery?.values ?? []),
    ]);
    const optPartitionsScanned = countRelationScansInPlan(
      optExplain.rows[0]?.["QUERY PLAN"][0]?.Plan,
      "partitioned_deal_events_p",
      false,
    );
    expect(optPartitionsScanned).toBe(1);

    // 2. With Pass 4 disabled: Postgres cannot propagate org_id across CTE -> scans all 4 partitions!
    spyClient.reset();
    const unoptimizedSession = createDrizzlePgSession({
      client: spyClient,
      schema: optimizerSchema,
      sessionOptions: {
        optimizer: { propagateCompositeKeyPredicates: false },
      },
    });
    await inspector.loadDealAndPartitionedEvents(
      unoptimizedSession,
      ORG_ALPHA_ID,
      DEAL_ONE_ID,
    );
    const unoptimizedQuery = spyClient.queries[0];
    const unoptExplain = await requirePool().query<{
      readonly "QUERY PLAN": readonly { readonly Plan: ExplainPlanNode }[];
    }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${unoptimizedQuery?.text ?? ""}`, [
      ...(unoptimizedQuery?.values ?? []),
    ]);
    const unoptPartitionsScanned = countRelationScansInPlan(
      unoptExplain.rows[0]?.["QUERY PLAN"][0]?.Plan,
      "partitioned_deal_events_p",
      false,
    );
    expect(unoptPartitionsScanned).toBe(4);
  });

  it("omits unvalidated, deferred, and incompatible foreign keys from optimizer metadata", async () => {
    const pool = requirePool();
    await pool.query(`
      CREATE SCHEMA metadata_cases;
      CREATE TABLE metadata_cases.parent (
        tenant bigint NOT NULL, id uuid PRIMARY KEY, UNIQUE (tenant, id)
      );
      CREATE TABLE metadata_cases.child (
        tenant bigint NOT NULL, id uuid NOT NULL, optional text, region smallint NOT NULL,
        FOREIGN KEY (region, id) REFERENCES metadata_cases.parent (tenant, id),
        FOREIGN KEY (tenant, id) REFERENCES metadata_cases.parent (tenant, id) DEFERRABLE
      );
      ALTER TABLE metadata_cases.child ADD CONSTRAINT pending_check
        FOREIGN KEY (tenant, id) REFERENCES metadata_cases.parent (tenant, id) NOT VALID;
    `);
    const introspect = () =>
      introspectPgSchemaMetadata(adaptNodePgPool(pool), "metadata_cases");
    const pending = await introspect();
    expect(pending.child?.notNullColumns).toEqual(["tenant", "id", "region"]);
    expect(pending.child?.compositeForeignKeys).toBeUndefined();
    await pool.query(
      "ALTER TABLE metadata_cases.child VALIDATE CONSTRAINT pending_check",
    );
    expect((await introspect()).child?.compositeForeignKeys).toEqual([
      {
        columns: ["tenant", "id"],
        referencedTable: "parent",
        referencedColumns: ["tenant", "id"],
      },
    ]);
  });

  it("works 100% Drizzle-free for Kysely & raw pg via generic SchemaMetadataProvider / introspectPgSchemaMetadata(pool)", async () => {
    const catalogMeta = await introspectPgSchemaMetadata(adaptNodePgPool(requirePool()));
    expect(catalogMeta.organizations?.primaryKey).toEqual(["id"]);
    expect(catalogMeta.partitioned_deal_events?.compositeForeignKeys).toEqual([
      {
        columns: ["org_id", "deal_id"],
        referencedTable: "deals",
        referencedColumns: ["org_id", "id"],
      },
    ]);

    spyClient.reset();
    const pgSession = createPgSession({
      client: spyClient,
      sessionOptions: {
        maxRoundTrips: 2,
        schemaMetadata: catalogMeta,
      },
    });
    const kysely = new Kysely<KyselyPartitionedDb>({
      dialect: new PostgresDialect({ pool: pgSession.db.asPgPool() }),
    });

    // 1. Pass 3 PK auto-coalescing on Kysely + raw pg without Drizzle!
    const [kyselyAlpha, rawBeta] = await Promise.all([
      kysely
        .selectFrom("organizations")
        .select(["id", "name"])
        .where("id", "=", ORG_ALPHA_ID)
        .executeTakeFirst(),
      pgSession.db.query<{ id: string; credits: number }>(
        'SELECT "id", "credits" FROM "organizations" WHERE "id" = $1',
        [ORG_BETA_ID],
      ),
    ]);

    expect(spyClient.queries).toHaveLength(1);
    expect(spyClient.queries[0]?.text).toContain('WHERE "organizations"."id" = ANY($1)');
    expect(kyselyAlpha).toEqual({ id: ORG_ALPHA_ID, name: "Alpha Corp" });
    expect(rawBeta.rows[0]).toEqual({ id: ORG_BETA_ID, credits: 2 });

    // 2. Pass 4 Cross-CTE partition pruning on Kysely without Drizzle!
    spyClient.reset();
    const fusedOut = await kyselyLoadPartitionedEvents(kysely, ORG_ALPHA_ID, DEAL_ONE_ID);
    expect(fusedOut.events).toHaveLength(1);
    expect(spyClient.queries).toHaveLength(1);

    const kyselyQuery = spyClient.queries[0];
    const explainRes = await requirePool().query<{
      readonly "QUERY PLAN": readonly { readonly Plan: ExplainPlanNode }[];
    }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${kyselyQuery?.text ?? ""}`, [
      ...(kyselyQuery?.values ?? []),
    ]);
    const partitionsScanned = countRelationScansInPlan(
      explainRes.rows[0]?.["QUERY PLAN"][0]?.Plan,
      "partitioned_deal_events_p",
      false,
    );
    expect(partitionsScanned).toBe(1);

    await kysely.destroy();
  });
});
