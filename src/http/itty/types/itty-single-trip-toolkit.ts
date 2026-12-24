import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { IttyRouterLike } from "../interfaces/itty-router-like.ts";
import type { IttyEagerAuthConfig } from "./itty-eager-auth-config.ts";

export type IttySingleTripToolkit<
  TRequest extends object,
  TEnv,
  TCtx,
  TSession extends GuardCapableSession,
> = {
  readonly wrapRouter: (
    router: IttyRouterLike<TRequest, TEnv, TCtx>,
  ) => (request: TRequest, env: TEnv, ctx: TCtx) => Promise<Response>;
  readonly getSession: (request: object) => TSession;
  readonly lazyAuth: (
    register: (
      request: TRequest,
      session: TSession,
      env: TEnv,
      ctx: TCtx,
    ) => Response | undefined | Promise<Response | undefined>,
  ) => (request: TRequest, env: TEnv, ctx: TCtx) => Promise<Response | undefined>;
  readonly eagerAuth: <TData = undefined>(
    config?: IttyEagerAuthConfig<TRequest, TEnv, TSession, TData>,
  ) => (request: TRequest, env: TEnv, ctx: TCtx) => Promise<Response | undefined>;
  readonly errorHandler: (error: unknown) => Response;
};
