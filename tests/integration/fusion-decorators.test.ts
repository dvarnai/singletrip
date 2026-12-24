import { beforeEach, describe, expect, it, vi } from "vitest";
import { fused, generateUuidV7, UnfusableBarrierError } from "singletrip";
import { transformSingleTripFused } from "singletrip/compiler";
import { createDrizzlePgSession } from "singletrip/drizzle";
import type { DrizzlePgSession } from "singletrip/drizzle";
import { CRM_DDL, crmSchema } from "../fixtures/crm-schema.ts";
import {
  MemberDirectory,
  OrganizationReader,
  Pricing,
} from "../fixtures/decorated-repositories.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

class Billing {
  private readonly repo: MemberDirectory;
  private readonly pricing: Pricing;

  public constructor(repo: MemberDirectory, pricing: Pricing) {
    this.repo = repo;
    this.pricing = pricing;
  }

  @fused
  public async charge(actor: string, cost: number) {
    const member = await this.repo.findById(actor);
    if (!member) {
      return null;
    }
    if (member.role !== "admin") {
      return null;
    }
    const org = await this.repo.organization(member.orgId);
    if (!org || !org.active || org.credits < cost) {
      return null;
    }
    return await this.repo.debit(org.id, cost);
  }

  @fused({ maxStages: 2 })
  public async chargeQuotedAmount(actor: string) {
    const member = await this.repo.findById(actor);
    if (!member) {
      return null;
    }
    if (member.role !== "admin") {
      return null;
    }
    const org = await this.repo.organization(member.orgId);
    if (!org?.active) {
      return null;
    }
    const amount = await this.pricing.quote(member.email, org.credits);
    return await this.repo.debit(org.id, amount);
  }

  @fused({ maxStages: 2 })
  public async debitThenReload(id: string) {
    await this.repo.debit(id, 1);
    const current = await this.repo.organization(id);
    return current?.credits;
  }

  @fused
  public async loadViaComment(id: string) {
    return await /* @singletrip-replayable */ this.repo.lookup(id);
  }

  @fused
  public async hiddenEffect(actor: string) {
    const member = await this.repo.findById(actor);
    if (!member) {
      return null;
    }
    return await /* @singletrip-replayable */ this.pricing.forward(member.email, 1);
  }
}

async function loadGroup(
  session: DrizzlePgSession<typeof crmSchema>,
  ids: readonly string[],
) {
  "use singletrip";
  const repo = new MemberDirectory(session);
  return await repo.findByIds(ids);
}

async function lookupOrganization(
  session: DrizzlePgSession<typeof crmSchema>,
  reader: OrganizationReader,
  actor: string,
) {
  "use singletrip";
  const repo = new MemberDirectory(session);
  const member = await repo.findById(actor);
  if (!member) {
    return null;
  }
  const [org] = await reader.fetch(member.orgId);
  return org?.name;
}

const orgId = generateUuidV7();
const admin = generateUuidV7();
const viewer = generateUuidV7();
const missing = generateUuidV7();

describe("Stage 3 fusion decorators across application modules", () => {
  const { requirePool } = usePostgres(CRM_DDL);

  beforeEach(async () => {
    const db = requirePool();
    await db.query("TRUNCATE organizations CASCADE");
    await db.query(
      `INSERT INTO organizations (id, name, credits, revenue_cents, metadata)
       VALUES ($1, 'Acme', 5, 0, '{"tier":"starter","region":"eu"}')`,
      [orgId],
    );
    await db.query(
      `INSERT INTO members (id, org_id, email, role)
       VALUES ($1, $2, 'admin@acme.test', 'admin'), ($3, $2, 'viewer@acme.test', 'viewer')`,
      [admin, orgId, viewer],
    );
  });

  function request() {
    const client = new RecordingPgClient(requirePool());
    const session = createDrizzlePgSession({ client, schema: crmSchema });
    const quote = vi.fn((_email: string, credits: number) => {
      expect(client.queries).toHaveLength(1);
      return Promise.resolve(credits - 2);
    });
    const service = new Billing(new MemberDirectory(session), new Pricing(quote));
    const expectTrips = (count: number) => {
      expect(client.queries).toHaveLength(count);
      expect(session.metrics().roundTripsUsed).toBe(count);
      for (const sql of client.executedSql) {
        expect(sql).toContain("/* singletrip:fuse");
      }
      if (count === 2) {
        expect(session.metrics().history[1]?.allowanceReason).toBe("fused:stage-2");
      }
    };
    return { client, session, quote, service, expectTrips };
  }

  async function expectBalance(credits: number) {
    const result = await requirePool().query(
      "SELECT credits FROM organizations WHERE id = $1",
      [orgId],
    );
    expect(result.rows).toEqual([{ credits }]);
  }

  it.each([
    ["admin", admin, 2, true],
    ["viewer", viewer, 2, false],
    ["unknown member", missing, 2, false],
    ["insufficient credits", admin, 6, false],
  ] as const)(
    "gates a decorated write for %s in one trip",
    async (_case, actor, cost, allowed) => {
      const { client, service, expectTrips } = request();
      const result = await service.charge(actor, cost);
      expect(result).toEqual(allowed ? { id: orgId, credits: 3 } : null);
      expectTrips(1);
      const sql = client.executedSql[0];
      expect(sql).toContain('"_st_guard_summary"');
      expect(sql).toMatch(/update "organizations"/iu);
      await expectBalance(allowed ? 3 : 5);
    },
  );

  it("constructs an imported repository and coalesces inherited findByIds calls", async () => {
    const { session, expectTrips } = request();
    const result = await loadGroup(session, [viewer, missing, admin, viewer]);
    expect(result.map((member) => member.id)).toEqual([viewer, admin, viewer]);
    expectTrips(1);
  });

  it("infers a thin typed SELECT wrapper for a dependent organization lookup", async () => {
    const { session, client, expectTrips } = request();
    const reader = new OrganizationReader(session);
    expect(await lookupOrganization(session, reader, admin)).toBe("Acme");
    expectTrips(1);
    expect(client.executedSql[0]).toMatch(/from "members"/iu);
    expect(client.executedSql[0]).toMatch(/from "organizations"/iu);
  });

  it("quotes once with hydrated arguments between reads and the debit", async () => {
    const { service, quote, expectTrips } = request();
    expect(await service.chargeQuotedAmount(admin)).toEqual({ id: orgId, credits: 2 });
    expect(quote).toHaveBeenCalledTimes(1);
    expect(quote).toHaveBeenCalledWith("admin@acme.test", 5);
    expectTrips(2);
    await expectBalance(2);
  });

  it("returns before a barrier when the member lacks permission", async () => {
    const { service, quote, expectTrips } = request();
    expect(await service.chargeQuotedAmount(viewer)).toBeNull();
    expect(quote).not.toHaveBeenCalled();
    expectTrips(1);
    await expectBalance(5);
  });

  it("reads the committed debit in a new stage", async () => {
    const { client, service, expectTrips } = request();
    expect(await service.debitThenReload(orgId)).toBe(4);
    expectTrips(2);
    expect(client.executedSql[0]).toMatch(/update "organizations"/iu);
    expect(client.executedSql[1]).toMatch(/from "organizations"/iu);
    await expectBalance(4);
  });

  it("requires a call-site marker for an unmarked custom method on the same class", async () => {
    const source = `
      import { MemberDirectory } from "../fixtures/decorated-repositories.ts";
      async function lookup(repo: MemberDirectory, id: string) {
        "use singletrip";
        return await repo.lookup(id);
      }
    `;
    expect(() =>
      transformSingleTripFused(source, { fileName: import.meta.filename }),
    ).toThrow(/lookup/u);
    const { service, expectTrips } = request();
    expect(await service.loadViaComment(viewer)).toMatchObject({ id: viewer });
    expectTrips(1);
  });

  it("blocks a nested barrier reached through a replayable call-site marker", async () => {
    const { service, quote, expectTrips } = request();
    await expect(service.hiddenEffect(admin)).rejects.toBeInstanceOf(
      UnfusableBarrierError,
    );
    expect(quote).not.toHaveBeenCalled();
    expectTrips(0);
    await expectBalance(5);
  });
});
