import { PgDialect } from "drizzle-orm/pg-core";
import { createPgSession, openPgPoolSession } from "../../connectors/pg/index.ts";
import type { PgSingleTripSession } from "../../connectors/pg/index.ts";
import { SingleTripSession } from "../../core/single-trip-session.ts";
import type { ManagedSession } from "../../core/types/managed-session.ts";
import { createDrizzleAdapter } from "./drizzle-compatibility.ts";
import { DrizzleSchemaMetadataProvider } from "./drizzle-schema-metadata-provider.ts";
import { PgMutationStepFactory } from "./pg-mutation-step-factory.ts";
import type { DrizzlePgPoolSessionRequest } from "./types/drizzle-pg-pool-session-request.ts";
import type { DrizzlePgSession } from "./types/drizzle-pg-session.ts";
import type { DrizzlePgSessionConfig } from "./types/drizzle-pg-session-config.ts";
import type { OpenDrizzlePgPoolConfig } from "./types/open-drizzle-pg-pool-config.ts";
import type { WithDrizzleOptions } from "./types/with-drizzle-options.ts";

function buildDrizzleSessionFromPg<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  pgSession: PgSingleTripSession,
  options?: WithDrizzleOptions<TSchema>,
): DrizzlePgSession<TSchema> {
  const { db, session } = createDrizzleAdapter(pgSession, options);
  const dialect = new PgDialect(options?.casing ? { casing: options.casing } : undefined);
  if (options?.schema) {
    pgSession.registerSchema(new DrizzleSchemaMetadataProvider(options.schema));
  }

  return new SingleTripSession({
    db,
    step: new PgMutationStepFactory(dialect, session),
    coordinator: pgSession.coordinator,
  });
}

export function withDrizzle<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  pgSession: PgSingleTripSession,
  options?: WithDrizzleOptions<TSchema>,
): DrizzlePgSession<TSchema>;
export function withDrizzle<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  managedPgSession: ManagedSession<PgSingleTripSession>,
  options?: WithDrizzleOptions<TSchema>,
): ManagedSession<DrizzlePgSession<TSchema>>;
export function withDrizzle<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  sessionOrManaged: PgSingleTripSession | ManagedSession<PgSingleTripSession>,
  options?: WithDrizzleOptions<TSchema>,
): DrizzlePgSession<TSchema> | ManagedSession<DrizzlePgSession<TSchema>> {
  if ("session" in sessionOrManaged) {
    const wrapped = buildDrizzleSessionFromPg(sessionOrManaged.session, options);
    return sessionOrManaged.close
      ? { session: wrapped, close: sessionOrManaged.close }
      : { session: wrapped };
  }
  return buildDrizzleSessionFromPg(sessionOrManaged, options);
}

export function createDrizzlePgSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(config: DrizzlePgSessionConfig<TSchema>): DrizzlePgSession<TSchema> {
  const pgSession = createPgSession({
    client: config.client,
    ...(config.sessionOptions ? { sessionOptions: config.sessionOptions } : {}),
  });
  return withDrizzle(pgSession, {
    ...(config.schema ? { schema: config.schema } : {}),
    ...(config.casing ? { casing: config.casing } : {}),
  });
}

export function openDrizzlePgPoolSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(config: OpenDrizzlePgPoolConfig<TSchema>): ManagedSession<DrizzlePgSession<TSchema>> {
  const managedPg = openPgPoolSession({
    connectionString: config.connectionString,
    ...(config.sessionOptions ? { sessionOptions: config.sessionOptions } : {}),
    ...(config.poolMax !== undefined ? { poolMax: config.poolMax } : {}),
    ...(config.connectionTimeoutMillis !== undefined
      ? { connectionTimeoutMillis: config.connectionTimeoutMillis }
      : {}),
    ...(config.idleTimeoutMillis !== undefined
      ? { idleTimeoutMillis: config.idleTimeoutMillis }
      : {}),
  });

  return withDrizzle(managedPg, {
    ...(config.schema ? { schema: config.schema } : {}),
    ...(config.casing ? { casing: config.casing } : {}),
  });
}

export async function withDrizzlePgPoolSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
  TResult = unknown,
>(request: DrizzlePgPoolSessionRequest<TSchema, TResult>): Promise<TResult> {
  const managed = openDrizzlePgPoolSession(request);
  try {
    return await request.action(managed.session);
  } finally {
    await managed.close?.();
  }
}
