import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { EagerGuardFollowUpBudget } from "../../../core/types/eager-guard-follow-up-budget.ts";
import type { GuardFailureMapper } from "../../../core/types/guard-failure-mapper.ts";
import type { HonoContextLike } from "../interfaces/hono-context-like.ts";

export type HonoEagerAuthConfig<
  TContext extends HonoContextLike,
  TSession extends GuardCapableSession,
  TData = undefined,
> = {
  readonly load?: (context: TContext, session: TSession) => Promise<TData>;
  readonly onVerified?: (context: TContext, data: TData) => void;
  readonly followUpBudget?: EagerGuardFollowUpBudget;
  readonly retainGuardsForFollowUp?: boolean;
  readonly mapGuardFailure?: GuardFailureMapper;
};
