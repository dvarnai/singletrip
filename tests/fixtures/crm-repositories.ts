import { desc, eq, inArray, sql } from "drizzle-orm";
import type { InferSelectModel } from "drizzle-orm";
import type {
  PgInsertStepBuilder,
  PgMutationStepFactory,
  PgUpdateStepBuilder,
  PostgresSingleTripSession,
} from "../../src/connectors/postgres/index.ts";
import { DrizzleTableRepository } from "../../src/index.ts";
import { auditLogs, deals, members, organizations } from "./crm-schema.ts";
import type { crmSchema } from "./crm-schema.ts";

type CrmSession = PostgresSingleTripSession<typeof crmSchema>;
type OrganizationRow = InferSelectModel<typeof organizations>;
type MemberRow = InferSelectModel<typeof members>;
type DealRow = InferSelectModel<typeof deals>;

export class OrganizationRepository extends DrizzleTableRepository<
  typeof organizations,
  typeof organizations.id,
  CrmSession["db"],
  PgMutationStepFactory
> {
  public constructor(session: CrmSession) {
    super({
      session,
      name: "organizations",
      table: organizations,
      idColumn: organizations.id,
      extractId: (row) => row.id,
    });
  }

  public listActive(): Promise<OrganizationRow[]> {
    return this.db
      .select()
      .from(organizations)
      .where(eq(organizations.active, true))
      .orderBy(organizations.name);
  }

  public debitCreditStep(
    orgId: string,
  ): PgUpdateStepBuilder<typeof organizations, { remainingCredits: number }[]> {
    return this.step
      .update(organizations)
      .set({ credits: sql`${organizations.credits} - 1` })
      .where(eq(organizations.id, orgId))
      .returning({ remainingCredits: organizations.credits });
  }
}

export class MemberRepository extends DrizzleTableRepository<
  typeof members,
  typeof members.id,
  CrmSession["db"],
  PgMutationStepFactory
> {
  public constructor(session: CrmSession) {
    super({
      session,
      name: "members",
      table: members,
      idColumn: members.id,
      extractId: (row) => row.id,
    });
  }

  public findByEmail(email: string): Promise<MemberRow | null> {
    return this.coalesceBy("byEmail", email, async (emails) => {
      const rows = await this.db
        .select()
        .from(members)
        .where(inArray(members.email, [...emails]));
      const map = new Map<string, MemberRow>();
      for (const row of rows) {
        map.set(row.email, row);
      }
      return map;
    });
  }
}

export class DealRepository extends DrizzleTableRepository<
  typeof deals,
  typeof deals.id,
  CrmSession["db"],
  PgMutationStepFactory
> {
  public constructor(session: CrmSession) {
    super({
      session,
      name: "deals",
      table: deals,
      idColumn: deals.id,
      extractId: (row) => row.id,
    });
  }

  public listByOrg(orgId: string): Promise<DealRow[]> {
    return this.db
      .select()
      .from(deals)
      .where(eq(deals.orgId, orgId))
      .orderBy(desc(deals.amountCents));
  }

  public createStep(input: {
    readonly orgId: string;
    readonly ownerId: string;
    readonly title: string;
    readonly amountCents: number;
  }): PgInsertStepBuilder<typeof deals, DealRow[]> {
    return this.step
      .insert(deals)
      .values({
        orgId: input.orgId,
        ownerId: input.ownerId,
        title: input.title,
        amountCents: input.amountCents,
      })
      .returning();
  }

  public recordAuditStep(input: {
    readonly orgId: string;
    readonly actorId: string;
    readonly action: string;
  }): PgInsertStepBuilder<typeof auditLogs> {
    return this.step.insert(auditLogs).values(input);
  }
}
