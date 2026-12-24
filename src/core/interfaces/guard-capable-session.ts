import type { GuardedReadOutcome } from "../types/guarded-read-outcome.ts";
import type { SessionMetrics } from "../types/session-metrics.ts";
import type { VerifyContextGuardsOptions } from "../types/verify-context-guards-options.ts";
import type { GuardQueryDescriptor } from "./guard-query-descriptor.ts";

export interface GuardCapableSession {
  addContextGuard(name: string, guard: GuardQueryDescriptor): void;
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
