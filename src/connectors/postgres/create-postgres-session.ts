import { createTableRelationsHelpers, extractTablesRelationalConfig } from "drizzle-orm";
import type { ExtractTablesWithRelations, RelationalSchemaConfig } from "drizzle-orm";
import { PgDatabase, PgDialect } from "drizzle-orm/pg-core";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import type { ManagedSession } from "../../core/types/managed-session.ts";
import { SingleTripCoordinator } from "../../core/single-trip-coordinator.ts";
import { SingleTripSession } from "../../core/single-trip-session.ts";
import { FusingPgSession } from "./fusing-pg-session.ts";
import type { PgQueryableClient } from "./interfaces/pg-queryable-client.ts";
import { PgMutationStepFactory } from "./pg-mutation-step-factory.ts";
import { PostgresConnector } from "./postgres-connector.ts";
import type { HyperdriveSessionRequest } from "./types/hyperdrive-session-request.ts";
import type { OpenHyperdriveSessionConfig } from "./types/open-hyperdrive-session-config.ts";
import type { PostgresSessionConfig } from "./types/postgres-session-config.ts";
import type { PostgresSingleTripSession } from "./types/postgres-single-trip-session.ts";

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

export function openHyperdriveSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  config: OpenHyperdriveSessionConfig<TSchema>,
): ManagedSession<PostgresSingleTripSession<TSchema>> {
  if (!config.binding.connectionString.trim()) {
    throw new Error("Hyperdrive binding connectionString is not configured.");
  }

  // Scope the pool strictly to this Worker invocation; Hyperdrive owns upstream pooling.
  // max: 1 suffices because singletrip fuses concurrent reads and CTE writes per tick.
  const pool = new pg.Pool({
    connectionString: config.binding.connectionString,
    max: config.poolMax ?? 1,
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? 5_000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 1_000,
  });
  pool.on("error", () => undefined);

  const queryablePool: PgQueryableClient = {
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

  const session = createPostgresSession<TSchema>({
    client: queryablePool,
    ...(config.schema ? { schema: config.schema } : {}),
    ...(config.casing ? { casing: config.casing } : {}),
    ...(config.sessionOptions ? { sessionOptions: config.sessionOptions } : {}),
  });

  return {
    session,
    close: () => pool.end(),
  };
}

export async function withHyperdriveSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
  TResult = unknown,
>(request: HyperdriveSessionRequest<TSchema, TResult>): Promise<TResult> {
  const managed = openHyperdriveSession(request);
  try {
    return await request.action(managed.session);
  } finally {
    await managed.close?.();
  }
}
