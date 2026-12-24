import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { barrier, CoalescingRepository, replayable } from "singletrip";
import type { DrizzlePgSession } from "singletrip/drizzle";
import { members, organizations } from "./crm-schema.ts";
import type { crmSchema } from "./crm-schema.ts";

@replayable
export class MemberDirectory extends CoalescingRepository<
  typeof members.$inferSelect,
  string,
  DrizzlePgSession<typeof crmSchema>
> {
  public constructor(session: DrizzlePgSession<typeof crmSchema>) {
    super(session, "member-directory");
  }

  protected override async loadByIds(ids: readonly string[]) {
    const rows = await this.session.db
      .select()
      .from(members)
      .where(inArray(members.id, [...ids]));
    const byId = new Map<string, typeof members.$inferSelect>();
    for (const row of rows) {
      byId.set(row.id, row);
    }
    return byId;
  }

  @replayable
  public async organization(id: string) {
    const [org] = await this.session.db
      .select()
      .from(organizations)
      .where(eq(organizations.id, id));
    return org;
  }

  @replayable({ writes: true })
  public async debit(id: string, cost: number) {
    const [changed] = await this.session.db
      .update(organizations)
      .set({ credits: sql`${organizations.credits} - ${cost}` })
      .where(and(eq(organizations.id, id), gte(organizations.credits, cost)))
      .returning({ id: organizations.id, credits: organizations.credits });
    return changed;
  }

  public lookup(id: string) {
    return this.findById(id);
  }
}

export class Pricing {
  private readonly getQuote: (email: string, credits: number) => Promise<number>;

  public constructor(getQuote: (email: string, credits: number) => Promise<number>) {
    this.getQuote = getQuote;
  }

  @barrier
  public quote(email: string, credits: number) {
    return this.getQuote(email, credits);
  }

  public forward(email: string, credits: number) {
    return this.quote(email, credits);
  }
}

export class OrganizationReader {
  private readonly session: DrizzlePgSession<typeof crmSchema>;

  public constructor(session: DrizzlePgSession<typeof crmSchema>) {
    this.session = session;
  }

  public fetch(id: string) {
    return this.session.db.select().from(organizations).where(eq(organizations.id, id));
  }
}
