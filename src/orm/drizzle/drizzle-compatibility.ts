import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgClient, NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  PgPreparedQuery,
  PgSession,
  PreparedQueryConfig,
} from "drizzle-orm/pg-core";
import type { PgSingleTripSession } from "../../connectors/pg/index.ts";
import { GuardRejectedError } from "../../core/errors/guard-rejected-error.ts";
import { InteractiveTransactionForbiddenError } from "../../core/errors/interactive-transaction-forbidden-error.ts";
import { RoundTripBudgetExceededError } from "../../core/errors/round-trip-budget-exceeded-error.ts";
import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { SingleTripCoordinator } from "../../core/single-trip-coordinator.ts";
import { createCteSymbolicResult } from "../../core/symbolic-cte-proxy.ts";
import {
  buildDrizzleQueryColumnMap,
  prepareDrizzleSchemaForFuse,
} from "./drizzle-fuse-metadata.ts";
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

// These are instance hooks, never prototype patches. Check the installed peer
// at the point where each hook becomes available, including prepared queries.
function requirePatchableMethod(target: unknown, key: string): void {
  if (
    typeof target !== "object" ||
    target === null ||
    typeof Reflect.get(target, key) !== "function"
  ) {
    throw new UnsupportedCapabilityError("drizzle-orm/node-postgres", key);
  }
  const own = Object.getOwnPropertyDescriptor(target, key);
  if (own ? !own.writable : !Object.isExtensible(target)) {
    throw new UnsupportedCapabilityError("drizzle-orm/node-postgres", `writable ${key}`);
  }
}

function requireDrizzleSession(metadata: unknown): PgSession {
  if (typeof metadata !== "object" || metadata === null || !("session" in metadata)) {
    throw new UnsupportedCapabilityError("drizzle-orm/node-postgres", "db._.session");
  }
  requirePatchableMethod(metadata.session, "prepareQuery");
  // Mutation builders use the schema-independent PgSession contract.
  return metadata.session as PgSession;
}

function interceptExecution(
  prepared: PgPreparedQuery<PreparedQueryConfig>,
  coordinator: SingleTripCoordinator,
  fieldToColumnMap: Readonly<Record<string, string>>,
  raw: boolean,
): void {
  requirePatchableMethod(prepared, "execute");
  const execute = prepared.execute.bind(prepared);
  prepared.execute = async (values) => {
    if (!raw && coordinator.isInsideFuseCapture) {
      coordinator.setNextQueryFuseMetadata({ fieldToColumnMap, rawSymbolic: true });
      await execute(values);
      const active = coordinator.activeFuseInterceptor;
      const id =
        active && "lastCapturedStepId" in active ? active.lastCapturedStepId : undefined;
      return typeof id === "string" ? createCteSymbolicResult(id) : [];
    }
    try {
      return await execute(values);
    } catch (error: unknown) {
      throw unwrapSingleTripError(error);
    }
  };
}

export function installDrizzleHooks<TSchema extends Record<string, unknown>>(
  db: NodePgDatabase<TSchema>,
  coordinator: SingleTripCoordinator,
  schema?: TSchema,
): PgSession {
  requirePatchableMethod(db, "transaction");
  const session = requireDrizzleSession(db._);
  const schemaColumnMap = prepareDrizzleSchemaForFuse(schema);
  const prepareQuery = session.prepareQuery.bind(session);
  session.prepareQuery = (...args) => {
    const prepared = prepareQuery(...args);
    // Raw execute(sql) already receives a pg result with symbolic .rows from
    // the client proxy. Only mapped queries need a synthetic result array.
    const raw = !args[1] && !args[3] && !args[4];
    const queryColumnMap = buildDrizzleQueryColumnMap(args[1], schemaColumnMap);
    interceptExecution(prepared, coordinator, queryColumnMap, raw);
    return prepared;
  };
  db.transaction = () => Promise.reject(new InteractiveTransactionForbiddenError());
  return session;
}

export function createDrizzleAdapter<TSchema extends Record<string, unknown>>(
  pgSession: PgSingleTripSession,
  options?: WithDrizzleOptions<TSchema>,
): { db: NodePgDatabase<TSchema>; session: PgSession } {
  const db = drizzle<TSchema, NodePgClient>({
    // Drizzle's node-postgres driver only calls query() on our client proxy.
    client: pgSession.db as unknown as NodePgClient,
    ...(options?.schema ? { schema: options.schema } : {}),
    ...(options?.casing ? { casing: options.casing } : {}),
  });
  const session = installDrizzleHooks(db, pgSession.coordinator, options?.schema);
  return { db, session };
}
