import { openPgPoolSession } from "../../connectors/pg/index.ts";
import type { PgSingleTripSession } from "../../connectors/pg/index.ts";
import type { ManagedSession } from "../../core/types/managed-session.ts";
import type { HyperdriveSessionRequest } from "./types/hyperdrive-session-request.ts";
import type { OpenHyperdriveSessionConfig } from "./types/open-hyperdrive-session-config.ts";

export function openHyperdriveSession(
  config: OpenHyperdriveSessionConfig,
): ManagedSession<PgSingleTripSession> {
  if (!config.binding.connectionString.trim()) {
    throw new Error("Hyperdrive binding connectionString is not configured.");
  }

  return openPgPoolSession({
    connectionString: config.binding.connectionString,
    poolMax: config.poolMax ?? 1,
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? 5_000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 1_000,
    ...(config.sessionOptions ? { sessionOptions: config.sessionOptions } : {}),
  });
}

export async function withHyperdriveSession<TResult>(
  request: HyperdriveSessionRequest<TResult>,
): Promise<TResult> {
  const managed = openHyperdriveSession(request);
  try {
    return await request.action(managed.session);
  } finally {
    await managed.close?.();
  }
}
