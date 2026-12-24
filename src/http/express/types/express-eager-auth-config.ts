import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { EagerGuardFollowUpBudget } from "../../../core/types/eager-guard-follow-up-budget.ts";
import type { GuardFailureMapper } from "../../../core/types/guard-failure-mapper.ts";
import type { ExpressRequestLike } from "../interfaces/express-request-like.ts";

export type ExpressEagerAuthConfig<
  TSession extends GuardCapableSession = GuardCapableSession,
  TData = undefined,
  TRequest extends ExpressRequestLike = ExpressRequestLike,
> = {
  readonly load?: (request: TRequest, session: TSession) => Promise<TData>;
  readonly onVerified?: (request: TRequest, data: TData) => void;
  readonly followUpBudget?: EagerGuardFollowUpBudget;
  readonly retainGuardsForFollowUp?: boolean;
  readonly mapGuardFailure?: GuardFailureMapper;
};
