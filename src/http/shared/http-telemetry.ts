import { defaultGuardFailureMapper } from "../../core/guard-outcomes.ts";
import type { GuardCapableSession } from "../../core/interfaces/guard-capable-session.ts";
import type { GuardFailureMapper } from "../../core/types/guard-failure-mapper.ts";
import type { ManagedSession } from "../../core/types/managed-session.ts";
import type { SessionMetrics } from "../../core/types/session-metrics.ts";

export function normalizeManagedSession<TSession extends GuardCapableSession>(
  candidate: TSession | ManagedSession<TSession>,
): ManagedSession<TSession> {
  if ("session" in candidate && typeof candidate.session === "object") {
    return candidate;
  }
  return { session: candidate as TSession };
}

export function formatSingleTripServerTiming(metrics: SessionMetrics): string {
  const dedupSuffix =
    metrics.deduplicatedStatements > 0
      ? `, ${String(metrics.deduplicatedStatements)} deduped`
      : "";
  return `singletrip;desc="${String(metrics.roundTripsUsed)} RTT (${String(metrics.statementsExecuted)} stmts, ${String(metrics.coalescedLookups)} coalesced${dedupSuffix})"`;
}

export function buildGuardFailureWebResponse(
  failedGuards: readonly string[],
  mapper: GuardFailureMapper = defaultGuardFailureMapper,
): Response {
  const resolution = mapper(failedGuards);
  return Response.json(
    {
      code: resolution.code,
      failedGuards: resolution.failedGuards,
    },
    { status: resolution.status },
  );
}

export function appendWebTelemetryHeaders(
  response: Response,
  metrics: SessionMetrics,
): Response {
  const mutable = new Response(response.body, response);
  mutable.headers.set("x-singletrip-rtt", String(metrics.roundTripsUsed));
  const timingValue = formatSingleTripServerTiming(metrics);
  const existingTiming = mutable.headers.get("server-timing");
  mutable.headers.set(
    "server-timing",
    existingTiming ? `${existingTiming}, ${timingValue}` : timingValue,
  );
  return mutable;
}
