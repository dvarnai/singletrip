import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { EagerGuardFollowUpBudget } from "../../../core/types/eager-guard-follow-up-budget.ts";
import type { GuardFailureMapper } from "../../../core/types/guard-failure-mapper.ts";

export type IttyEagerAuthConfig<
  TRequest extends object,
  TEnv,
  TSession extends GuardCapableSession,
  TData = undefined,
> = {
  readonly load?: (request: TRequest, session: TSession, env: TEnv) => Promise<TData>;
  readonly onVerified?: (request: TRequest, data: TData) => void;
  readonly followUpBudget?: EagerGuardFollowUpBudget;
  readonly retainGuardsForFollowUp?: boolean;
  readonly mapGuardFailure?: GuardFailureMapper;
};
