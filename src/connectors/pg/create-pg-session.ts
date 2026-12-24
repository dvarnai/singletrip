import pg from "pg";
import { SingleTripCoordinator } from "../../core/single-trip-coordinator.ts";
import { SingleTripSession } from "../../core/single-trip-session.ts";
import type { ManagedSession } from "../../core/types/managed-session.ts";
import type { PgDriverClient } from "./interfaces/pg-driver-client.ts";
import { PgRawStepFactory } from "./pg-raw-step-factory.ts";
import { PostgresConnector } from "./postgres-connector.ts";
import { SingleTripPgClient } from "./single-trip-pg-client.ts";
import type { OpenPgPoolConfig } from "./types/open-pg-pool-config.ts";
import type { PgPoolSessionRequest } from "./types/pg-pool-session-request.ts";
import type { PgSessionConfig } from "./types/pg-session-config.ts";
import type { PgSingleTripSession } from "./types/pg-single-trip-session.ts";

export function adaptNodePgPool(pool: pg.Pool): PgDriverClient {
  return {
    query: (queryConfig) => {
      const values = queryConfig.values ? [...queryConfig.values] : undefined;
      const customTypes = queryConfig.types
        ? {
            getTypeParser: queryConfig.types
              .getTypeParser as unknown as typeof pg.types.getTypeParser,
          }
        : undefined;

      if (queryConfig.rowMode === "array") {
        return pool.query({
          text: queryConfig.text,
          ...(values ? { values } : {}),
          rowMode: "array",
          ...(customTypes ? { types: customTypes } : {}),
        });
      }

      return pool.query({
        text: queryConfig.text,
        ...(values ? { values } : {}),
        ...(customTypes ? { types: customTypes } : {}),
      });
    },
  };
}

export function createPgSession(config: PgSessionConfig): PgSingleTripSession {
  const connector = new PostgresConnector(config.client);
  const coordinator = new SingleTripCoordinator(connector, config.sessionOptions);
  const pgClient = new SingleTripPgClient(coordinator);
  const step = new PgRawStepFactory();

  return new SingleTripSession({
    db: pgClient,
    step,
    coordinator,
  });
}

export function openPgPoolSession(
  config: OpenPgPoolConfig,
): ManagedSession<PgSingleTripSession> {
  if (!config.connectionString.trim()) {
    throw new Error("PostgreSQL connectionString is not configured.");
  }

  const pool = new pg.Pool({
    connectionString: config.connectionString,
    max: config.poolMax ?? 5,
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? 5_000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 10_000,
  });
  pool.on("error", () => undefined);

  const session = createPgSession({
    client: adaptNodePgPool(pool),
    ...(config.sessionOptions ? { sessionOptions: config.sessionOptions } : {}),
  });

  return {
    session,
    close: () => pool.end(),
  };
}

export async function withPgPoolSession<TResult>(
  request: PgPoolSessionRequest<TResult>,
): Promise<TResult> {
  const managed = openPgPoolSession(request);
  try {
    return await request.action(managed.session);
  } finally {
    await managed.close?.();
  }
}
