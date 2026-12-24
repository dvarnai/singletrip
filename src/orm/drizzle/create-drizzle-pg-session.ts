import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgClient } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PgSession } from "drizzle-orm/pg-core";
import { createPgSession, openPgPoolSession } from "../../connectors/pg/index.ts";
import type { PgSingleTripSession } from "../../connectors/pg/index.ts";
import { GuardRejectedError } from "../../core/errors/guard-rejected-error.ts";
import { InteractiveTransactionForbiddenError } from "../../core/errors/interactive-transaction-forbidden-error.ts";
import { RoundTripBudgetExceededError } from "../../core/errors/round-trip-budget-exceeded-error.ts";
import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { SingleTripCoordinator } from "../../core/single-trip-coordinator.ts";
import { SingleTripSession } from "../../core/single-trip-session.ts";
import { createCteSymbolicResult } from "../../core/symbolic-cte-proxy.ts";
import type { ManagedSession } from "../../core/types/managed-session.ts";
import {
  buildDrizzleQueryColumnMap,
  prepareDrizzleSchemaForFuse,
} from "./drizzle-fuse-metadata.ts";
import { DrizzleSchemaMetadataProvider } from "./drizzle-schema-metadata-provider.ts";
import { PgMutationStepFactory } from "./pg-mutation-step-factory.ts";
import type { DrizzlePgPoolSessionRequest } from "./types/drizzle-pg-pool-session-request.ts";
import type { DrizzlePgSession } from "./types/drizzle-pg-session.ts";
import type { DrizzlePgSessionConfig } from "./types/drizzle-pg-session-config.ts";
import type { OpenDrizzlePgPoolConfig } from "./types/open-drizzle-pg-pool-config.ts";
import type { WithDrizzleOptions } from "./types/with-drizzle-options.ts";

function unwrapSingleTripError(error: unknown): unknown {
  if (
    error instanceof Error &&
    "cause" in error &&
    (error.cause instanceof RoundTripBudgetExceededError ||
      error.cause instanceof InteractiveTransactionForbiddenError ||
      error.cause instanceof UnsupportedCapabilityError ||
      error.cause instanceof GuardRejectedError)
  ) {
    return error.cause;
  }
  return error;
}

function patchDrizzleSessionErrors(
  session: PgSession,
  coordinator: SingleTripCoordinator,
  schemaColumnMap: Readonly<Record<string, string>>,
): void {
  const mutableSession = session as unknown as {
    prepareQuery: (...args: readonly unknown[]) => {
      execute: (placeholderValues?: Record<string, unknown>) => Promise<unknown>;
    };
  };
  const originalPrepareQuery = mutableSession.prepareQuery.bind(session);
  mutableSession.prepareQuery = (...args: readonly unknown[]) => {
    const queryColumnMap = buildDrizzleQueryColumnMap(args[1], schemaColumnMap);
    const prepared = originalPrepareQuery(...args);
    const originalExecute = prepared.execute.bind(prepared);
    prepared.execute = async (placeholderValues?: Record<string, unknown>) => {
      if (coordinator.isInsideFuseCapture) {
        coordinator.setNextQueryFuseMetadata({
          fieldToColumnMap: queryColumnMap,
          rawSymbolic: true,
        });
        await originalExecute(placeholderValues);
        const capturedId = (
          coordinator.activeFuseInterceptor as
            { readonly lastCapturedStepId?: string } | undefined
        )?.lastCapturedStepId;
        return capturedId ? createCteSymbolicResult(capturedId) : [];
      }
      try {
        return await originalExecute(placeholderValues);
      } catch (error: unknown) {
        throw unwrapSingleTripError(error);
      }
    };
    return prepared;
  };
}

function buildDrizzleSessionFromPg<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  pgSession: PgSingleTripSession,
  options?: WithDrizzleOptions<TSchema>,
): DrizzlePgSession<TSchema> {
  const db = drizzle<TSchema, NodePgClient>({
    client: pgSession.db as unknown as NodePgClient,
    ...(options?.schema ? { schema: options.schema } : {}),
    ...(options?.casing ? { casing: options.casing } : {}),
  });

  (db as unknown as { transaction: () => Promise<never> }).transaction = () =>
    Promise.reject(new InteractiveTransactionForbiddenError());

  const dialect = new PgDialect(options?.casing ? { casing: options.casing } : undefined);
  const internalSession = (
    db as unknown as {
      readonly _: { readonly session: PgSession };
    }
  )._.session;

  const schemaColumnMap = prepareDrizzleSchemaForFuse(options?.schema);
  if (options?.schema) {
    pgSession.registerSchema(new DrizzleSchemaMetadataProvider(options.schema));
  }
  patchDrizzleSessionErrors(internalSession, pgSession.coordinator, schemaColumnMap);

  const step = new PgMutationStepFactory(dialect, internalSession);

  return new SingleTripSession({
    db,
    step,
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
