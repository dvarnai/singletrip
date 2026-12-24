import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { GuardFailureMapper } from "../../../core/types/guard-failure-mapper.ts";
import type { ManagedSession } from "../../../core/types/managed-session.ts";
import type { IttyInvocation } from "./itty-invocation.ts";

export type IttyWrapperConfig<
  TSession extends GuardCapableSession,
  TRequest extends object = Request,
  TEnv = unknown,
  TCtx = unknown,
> = {
  readonly createSession: (
    invocation: IttyInvocation<TRequest, TEnv, TCtx>,
  ) => TSession | ManagedSession<TSession> | Promise<TSession | ManagedSession<TSession>>;
  readonly telemetryHeaders?: boolean;
  readonly mapGuardFailure?: GuardFailureMapper;
};
