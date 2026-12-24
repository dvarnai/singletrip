import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { HonoContextLike } from "../interfaces/hono-context-like.ts";
import type { HonoEagerAuthConfig } from "./hono-eager-auth-config.ts";

export type HonoSingleTripToolkit<
  TContext extends HonoContextLike,
  TSession extends GuardCapableSession,
> = {
  readonly middleware: (context: TContext, next: () => Promise<void>) => Promise<void>;
  readonly getSession: (context: HonoContextLike) => TSession;
  readonly lazyAuth: (
    register: (
      context: TContext,
      session: TSession,
    ) => Response | undefined | Promise<Response | undefined>,
  ) => (context: TContext, next: () => Promise<void>) => Promise<Response | undefined>;
  readonly eagerAuth: <TData = undefined>(
    config?: HonoEagerAuthConfig<TContext, TSession, TData>,
  ) => (context: TContext, next: () => Promise<void>) => Promise<Response | undefined>;
  readonly errorHandler: (error: Error, context: TContext) => Response;
};
