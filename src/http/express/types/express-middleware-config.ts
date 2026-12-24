import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { GuardFailureMapper } from "../../../core/types/guard-failure-mapper.ts";
import type { ManagedSession } from "../../../core/types/managed-session.ts";
import type { ExpressRequestLike } from "../interfaces/express-request-like.ts";

export type ExpressMiddlewareConfig<
  TSession extends GuardCapableSession,
  TRequest extends ExpressRequestLike = ExpressRequestLike,
> = {
  readonly createSession: (
    request: TRequest,
  ) => TSession | ManagedSession<TSession> | Promise<TSession | ManagedSession<TSession>>;
  readonly telemetryHeaders?: boolean;
  readonly mapGuardFailure?: GuardFailureMapper;
};
