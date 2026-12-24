import { openPostgresPoolSession } from "../../connectors/postgres/index.ts";
import type { PostgresSingleTripSession } from "../../connectors/postgres/index.ts";
import type { ManagedSession } from "../../core/types/managed-session.ts";
import type { HyperdriveSessionRequest } from "./types/hyperdrive-session-request.ts";
import type { OpenHyperdriveSessionConfig } from "./types/open-hyperdrive-session-config.ts";

export function openHyperdriveSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  config: OpenHyperdriveSessionConfig<TSchema>,
): ManagedSession<PostgresSingleTripSession<TSchema>> {
  if (!config.binding.connectionString.trim()) {
    throw new Error("Hyperdrive binding connectionString is not configured.");
  }

  // Cloudflare Workers forbid sharing sockets across request invocations, while
  // Hyperdrive maintains the persistent upstream pool near the database.
  // Defaulting poolMax: 1 minimizes upstream connection pressure because singletrip
  // fuses concurrent reads and CTE mutations into a single query per tick.
  return openPostgresPoolSession<TSchema>({
    connectionString: config.binding.connectionString,
    poolMax: config.poolMax ?? 1,
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? 5_000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 1_000,
    ...(config.schema ? { schema: config.schema } : {}),
    ...(config.casing ? { casing: config.casing } : {}),
    ...(config.sessionOptions ? { sessionOptions: config.sessionOptions } : {}),
  });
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
