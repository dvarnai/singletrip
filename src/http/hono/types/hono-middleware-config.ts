import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { GuardFailureMapper } from "../../../core/types/guard-failure-mapper.ts";
import type { ManagedSession } from "../../../core/types/managed-session.ts";
import type { HonoContextLike } from "../interfaces/hono-context-like.ts";

export type HonoMiddlewareConfig<
  TSession extends GuardCapableSession,
  TContext extends HonoContextLike = HonoContextLike,
> = {
  readonly createSession: (
    context: TContext,
  ) => TSession | ManagedSession<TSession> | Promise<TSession | ManagedSession<TSession>>;
  readonly bindContext?: (context: TContext, session: TSession) => void;
  readonly telemetryHeaders?: boolean;
  readonly mapGuardFailure?: GuardFailureMapper;
};
