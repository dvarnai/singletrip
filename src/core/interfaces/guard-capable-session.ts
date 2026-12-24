import type { GuardedReadOutcome } from "../types/guarded-read-outcome.ts";
import type { QuerySource } from "../types/query-source.ts";
import type { SessionMetrics } from "../types/session-metrics.ts";
import type { VerifyContextGuardsOptions } from "../types/verify-context-guards-options.ts";

export interface GuardCapableSession {
  addContextGuard(name: string, guard: QuerySource): void;
  verifyContextGuards<TData = undefined>(
    options?: VerifyContextGuardsOptions<TData>,
  ): Promise<GuardedReadOutcome<string, TData>>;
  withAdditionalBudget<TResult>(
    additionalTrips: number,
    reason: string,
    action: () => Promise<TResult>,
  ): Promise<TResult>;
  metrics(): SessionMetrics;
}
