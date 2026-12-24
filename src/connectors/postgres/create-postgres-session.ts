import { createTableRelationsHelpers, extractTablesRelationalConfig } from "drizzle-orm";
import type { ExtractTablesWithRelations, RelationalSchemaConfig } from "drizzle-orm";
import { PgDatabase, PgDialect } from "drizzle-orm/pg-core";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import { SingleTripCoordinator } from "../../core/single-trip-coordinator.ts";
import { SingleTripSession } from "../../core/single-trip-session.ts";
import type { ManagedSession } from "../../core/types/managed-session.ts";
import { FusingPgSession } from "./fusing-pg-session.ts";
import type { PgQueryableClient } from "./interfaces/pg-queryable-client.ts";
import { PgMutationStepFactory } from "./pg-mutation-step-factory.ts";
import { PostgresConnector } from "./postgres-connector.ts";
import type { OpenPostgresPoolConfig } from "./types/open-postgres-pool-config.ts";
import type { PostgresPoolSessionRequest } from "./types/postgres-pool-session-request.ts";
import type { PostgresSessionConfig } from "./types/postgres-session-config.ts";
import type { PostgresSingleTripSession } from "./types/postgres-single-trip-session.ts";

export function adaptNodePgPool(pool: pg.Pool): PgQueryableClient {
  return {
    query: (queryConfig) =>
      pool.query({
        text: queryConfig.text,
        ...(queryConfig.values ? { values: [...queryConfig.values] } : {}),
        rowMode: "array",
        ...(queryConfig.types
          ? {
              types: {
                getTypeParser: queryConfig.types
                  .getTypeParser as unknown as typeof pg.types.getTypeParser,
              },
            }
          : {}),
      }),
  };
}

export function createPostgresSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(config: PostgresSessionConfig<TSchema>): PostgresSingleTripSession<TSchema> {
  const dialect = new PgDialect(config.casing ? { casing: config.casing } : undefined);
  const connector = new PostgresConnector(config.client);
  const coordinator = new SingleTripCoordinator(connector, config.sessionOptions);

  let schemaConfig:
    RelationalSchemaConfig<ExtractTablesWithRelations<TSchema>> | undefined;
  if (config.schema) {
    const extracted = extractTablesRelationalConfig(
      config.schema,
      createTableRelationsHelpers,
    );
    schemaConfig = {
      fullSchema: config.schema,
      schema: extracted.tables as ExtractTablesWithRelations<TSchema>,
      tableNamesMap: extracted.tableNamesMap,
    };
  }

  const pgSession = new FusingPgSession(dialect, coordinator);

  const db = new PgDatabase<
    PgQueryResultHKT,
    TSchema,
    ExtractTablesWithRelations<TSchema>
  >(dialect, pgSession, schemaConfig);

  const step = new PgMutationStepFactory(dialect, pgSession);

  return new SingleTripSession({
    db,
    step,
    coordinator,
  });
}

export function openPostgresPoolSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  config: OpenPostgresPoolConfig<TSchema>,
): ManagedSession<PostgresSingleTripSession<TSchema>> {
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

  const session = createPostgresSession<TSchema>({
    client: adaptNodePgPool(pool),
    ...(config.schema ? { schema: config.schema } : {}),
    ...(config.casing ? { casing: config.casing } : {}),
    ...(config.sessionOptions ? { sessionOptions: config.sessionOptions } : {}),
  });

  return {
    session,
    close: () => pool.end(),
  };
}

export async function withPostgresPoolSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
  TResult = unknown,
>(request: PostgresPoolSessionRequest<TSchema, TResult>): Promise<TResult> {
  const managed = openPostgresPoolSession(request);
  try {
    return await request.action(managed.session);
  } finally {
    await managed.close?.();
  }
}
