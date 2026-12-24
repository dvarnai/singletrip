import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { and, eq, gt } from "drizzle-orm";
import express from "express";
import { Hono } from "hono";
import { AutoRouter } from "itty-router";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adaptNodePgPool } from "../../src/connectors/pg/index.ts";
import type { PgDriverClient } from "../../src/connectors/pg/index.ts";
import { createExpressSingleTrip } from "../../src/http/express/index.ts";
import { createHonoSingleTrip } from "../../src/http/hono/index.ts";
import { createIttySingleTrip } from "../../src/http/itty/index.ts";
import type { InferDatabaseSession } from "../../src/index.ts";
import { createDrizzlePgSession } from "../../src/orm/drizzle/index.ts";
import { DealRepository, OrganizationRepository } from "../fixtures/crm-repositories.ts";
import { CRM_DDL, crmSchema, members, organizations } from "../fixtures/crm-schema.ts";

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

function buildAppSession(client: PgDriverClient) {
  return createDrizzlePgSession({ client, schema: crmSchema });
}

type AppSession = InferDatabaseSession<typeof buildAppSession>;

async function withListeningServer(
  app: ReturnType<typeof express>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = await new Promise((resolve) => {
    const started = app.listen(0, "127.0.0.1", () => {
      resolve(started);
    });
  });

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${String(address.port)}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }
}

const ORG_ALPHA_ID = "11111111-1111-4111-8111-111111111111";
const ORG_EMPTY_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEMBER_VIEWER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function registerActorGuards(session: AppSession, actorId: string, orgId: string): void {
  session.addContextGuard(
    "auth:session_active",
    session.db.select({ id: members.id }).from(members).where(eq(members.id, actorId)),
  );
  session.addContextGuard(
    "auth:workspace_admin",
    session.db
      .select({ id: members.id })
      .from(members)
      .where(
        and(eq(members.id, actorId), eq(members.orgId, orgId), eq(members.role, "admin")),
      ),
  );
}

describe("HTTP Framework Adapters: Hono, itty-router, and Express (Docker)", () => {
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
         ($1, 'Alpha Corp', 2, 10000, '{"tier":"enterprise","region":"eu-central-1"}'::jsonb, true),
         ($2, 'Zero Credits Inc', 0, 0, '{"tier":"starter","region":"us-east-1"}'::jsonb, true)`,
      [ORG_ALPHA_ID, ORG_EMPTY_ID],
    );
    await activePool.query(
      `INSERT INTO members (id, org_id, email, role)
       VALUES
         ($1, $3, 'admin@alpha.test', 'admin'),
         ($2, $3, 'viewer@alpha.test', 'viewer')`,
      [MEMBER_ADMIN_ID, MEMBER_VIEWER_ID, ORG_ALPHA_ID],
    );
    spyClient.reset();
  });

  it("integrates with Hono: 1-RTT lazy auth reads, GuardRejectedError 403 mutations, eager auth before R2, and Server-Timing headers", async () => {
    const app = new Hono();
    const st = createHonoSingleTrip({
      createSession: () => buildAppSession(spyClient),
    });

    app.onError(st.errorHandler);
    app.use("*", st.middleware);

    app.use(
      "/api/*",
      st.lazyAuth((c, session) => {
        const actorId = c.req.header("x-actor-id");
        const orgId = c.req.header("x-org-id") ?? ORG_ALPHA_ID;
        if (!actorId) {
          return Response.json({ code: "missing_header" }, { status: 401 });
        }
        registerActorGuards(session, actorId, orgId);
        return undefined;
      }),
    );

    app.get("/api/org", async (c) => {
      const session = st.getSession(c);
      const orgRepo = new OrganizationRepository(session);
      const org = session.unwrap(
        await session.readWithGuards({}, () => orgRepo.findById(ORG_ALPHA_ID)),
      );
      return c.json({ name: org?.name ?? null });
    });

    app.post("/api/deals", async (c) => {
      const session = st.getSession(c);
      const dealRepo = new DealRepository(session);
      const results = session.unwrap(
        await session.mutate({
          steps: {
            deal: dealRepo.createStep({
              orgId: ORG_ALPHA_ID,
              ownerId: MEMBER_ADMIN_ID,
              title: "Hono Deal",
              amountCents: 50_000,
            }),
          },
        }),
      );
      return c.json({ id: results.deal[0]?.id }, 201);
    });

    let r2BucketTouched = false;
    app.get("/api/files/secret", st.eagerAuth(), (c) => {
      r2BucketTouched = true;
      return c.json({ downloaded: true });
    });

    const readRes = await app.request("http://localhost/api/org", {
      headers: { "x-actor-id": MEMBER_ADMIN_ID },
    });
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toEqual({ name: "Alpha Corp" });
    expect(readRes.headers.get("x-singletrip-rtt")).toBe("1");
    expect(readRes.headers.get("server-timing")).toContain("1 RTT");
    expect(spyClient.executedSql).toHaveLength(1);

    spyClient.reset();
    const forbiddenRes = await app.request("http://localhost/api/deals", {
      method: "POST",
      headers: { "x-actor-id": MEMBER_VIEWER_ID },
    });
    expect(forbiddenRes.status).toBe(403);
    expect(await forbiddenRes.json()).toEqual({
      code: "forbidden",
      failedGuards: ["auth:workspace_admin"],
    });
    expect(spyClient.executedSql).toHaveLength(1);

    spyClient.reset();
    const unknownActorRes = await app.request("http://localhost/api/files/secret", {
      headers: { "x-actor-id": "00000000-0000-4000-8000-000000000000" },
    });
    expect(unknownActorRes.status).toBe(401);
    expect(r2BucketTouched).toBe(false);
    expect(spyClient.executedSql).toHaveLength(1);
  });

  it("integrates with itty-router: wrapRouter, lazy auth, eager auth, and 401/403 status mapping", async () => {
    const st = createIttySingleTrip({
      createSession: () => buildAppSession(spyClient),
    });
    const router = AutoRouter({ catch: st.errorHandler });

    const requireActor = st.lazyAuth((request, session) => {
      const actorId = request.headers.get("x-actor-id");
      if (!actorId) {
        return Response.json({ code: "unauthorized" }, { status: 401 });
      }
      registerActorGuards(session, actorId, ORG_ALPHA_ID);
      return undefined;
    });

    router.get("/api/org", requireActor, async (request) => {
      const session = st.getSession(request);
      const orgRepo = new OrganizationRepository(session);
      const org = session.unwrap(
        await session.readWithGuards({}, () => orgRepo.findById(ORG_ALPHA_ID)),
      );
      return { name: org?.name ?? null };
    });

    let externalStreamStarted = false;
    router.post("/api/external", requireActor, st.eagerAuth(), () => {
      externalStreamStarted = true;
      return { started: true };
    });

    const fetchHandler = st.wrapRouter(router);

    const okRes = await fetchHandler(
      new Request("http://localhost/api/org", {
        headers: { "x-actor-id": MEMBER_ADMIN_ID },
      }),
      {},
      {},
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ name: "Alpha Corp" });
    expect(okRes.headers.get("x-singletrip-rtt")).toBe("1");
    expect(spyClient.executedSql).toHaveLength(1);

    spyClient.reset();
    const deniedExternal = await fetchHandler(
      new Request("http://localhost/api/external", {
        method: "POST",
        headers: { "x-actor-id": MEMBER_VIEWER_ID },
      }),
      {},
      {},
    );
    expect(deniedExternal.status).toBe(403);
    expect(externalStreamStarted).toBe(false);
    expect(spyClient.executedSql).toHaveLength(1);
  });

  it("integrates with Express over real HTTP: writeHead telemetry, close cleanup, lazy/eager auth, and 409 domain guard mapping", async () => {
    let closedSessions = 0;
    const app = express();
    app.use(express.json());

    const st = createExpressSingleTrip({
      createSession: () => ({
        session: buildAppSession(spyClient),
        close: () => {
          closedSessions += 1;
        },
      }),
    });

    app.use(st.middleware);

    app.use(
      "/api",
      st.lazyAuth((req, res, session) => {
        const actorId = req.header("x-actor-id");
        const orgId = req.header("x-org-id") ?? ORG_ALPHA_ID;
        if (!actorId) {
          res.status(401).json({ code: "missing_actor" });
          return;
        }
        registerActorGuards(session, actorId, orgId);
      }),
    );

    app.get("/api/org", async (req, res) => {
      const session = st.getSession(req);
      const orgRepo = new OrganizationRepository(session);
      const org = session.unwrap(
        await session.readWithGuards({}, () => orgRepo.findById(ORG_ALPHA_ID)),
      );
      res.json({ name: org?.name ?? null });
    });

    app.post("/api/debit-empty", async (req, res) => {
      const session = st.getSession(req);
      const orgRepo = new OrganizationRepository(session);
      const results = session.unwrap(
        await session.mutate({
          guards: {
            "domain:has_credits": session.db
              .select({ id: organizations.id })
              .from(organizations)
              .where(
                and(eq(organizations.id, ORG_EMPTY_ID), gt(organizations.credits, 0)),
              ),
          },
          steps: {
            debit: orgRepo.debitCreditStep(ORG_EMPTY_ID),
          },
        }),
      );
      res.json(results.debit);
    });

    let aiInvoked = false;
    app.post("/api/ai", st.eagerAuth(), (_req, res) => {
      aiInvoked = true;
      res.json({ generated: true });
    });

    app.use(st.errorHandler);

    await withListeningServer(app, async (baseUrl) => {
      const getRes = await fetch(`${baseUrl}/api/org`, {
        headers: { "x-actor-id": MEMBER_ADMIN_ID },
      });
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ name: "Alpha Corp" });
      expect(getRes.headers.get("x-singletrip-rtt")).toBe("1");
      expect(getRes.headers.get("server-timing")).toContain("1 RTT");
      expect(spyClient.executedSql).toHaveLength(1);

      spyClient.reset();
      const conflictRes = await fetch(`${baseUrl}/api/debit-empty`, {
        method: "POST",
        headers: { "x-actor-id": MEMBER_ADMIN_ID },
      });
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toEqual({
        code: "precondition_failed",
        failedGuards: ["domain:has_credits"],
      });
      expect(spyClient.executedSql).toHaveLength(1);

      spyClient.reset();
      const forbiddenEagerRes = await fetch(`${baseUrl}/api/ai`, {
        method: "POST",
        headers: { "x-actor-id": MEMBER_VIEWER_ID },
      });
      expect(forbiddenEagerRes.status).toBe(403);
      expect(aiInvoked).toBe(false);
      expect(spyClient.executedSql).toHaveLength(1);
      expect(closedSessions).toBeGreaterThanOrEqual(2);
    });
  });
});
