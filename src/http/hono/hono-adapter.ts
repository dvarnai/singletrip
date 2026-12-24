import { GuardRejectedError } from "../../core/errors/guard-rejected-error.ts";
import type { GuardCapableSession } from "../../core/interfaces/guard-capable-session.ts";
import type { GuardFailureMapper } from "../../core/types/guard-failure-mapper.ts";
import {
  appendWebTelemetryHeaders,
  buildGuardFailureWebResponse,
  normalizeManagedSession,
} from "../shared/http-telemetry.ts";
import type { HonoContextLike } from "./interfaces/hono-context-like.ts";
import type { HonoEagerAuthConfig } from "./types/hono-eager-auth-config.ts";
import type { HonoMiddlewareConfig } from "./types/hono-middleware-config.ts";
import type { HonoSingleTripToolkit } from "./types/hono-single-trip-toolkit.ts";

export function singleTripHonoErrorHandler<TContext extends HonoContextLike>(options?: {
  readonly mapGuardFailure?: GuardFailureMapper;
  readonly onUnhandledError?: (error: Error, context: TContext) => Response;
}): (error: Error, context: TContext) => Response {
  return (error: Error, context: TContext): Response => {
    if (error instanceof GuardRejectedError) {
      return buildGuardFailureWebResponse(error.failedGuards, options?.mapGuardFailure);
    }
    if (options?.onUnhandledError) {
      return options.onUnhandledError(error, context);
    }
    return Response.json({ code: "internal_error" }, { status: 500 });
  };
}

export function createHonoSingleTrip<
  TSession extends GuardCapableSession,
  TContext extends HonoContextLike = HonoContextLike,
>(
  config: HonoMiddlewareConfig<TSession, TContext>,
): HonoSingleTripToolkit<TContext, TSession> {
  const sessionStore = new WeakMap<object, TSession>();
  const emitTelemetry = config.telemetryHeaders ?? true;

  const getSession = (context: HonoContextLike): TSession => {
    const found = sessionStore.get(context) ?? sessionStore.get(context.req.raw);
    if (!found) {
      throw new Error(
        "No SingleTripSession is bound to this Hono context. Register toolkit.middleware first.",
      );
    }
    return found;
  };

  const middleware = async (
    context: TContext,
    next: () => Promise<void>,
  ): Promise<void> => {
    const managed = normalizeManagedSession(await config.createSession(context));
    const { session } = managed;
    try {
      sessionStore.set(context, session);
      sessionStore.set(context.req.raw, session);
      config.bindContext?.(context, session);

      await next();

      if (context.error instanceof GuardRejectedError) {
        context.res = buildGuardFailureWebResponse(
          context.error.failedGuards,
          config.mapGuardFailure,
        );
        context.error = undefined;
      }

      if (emitTelemetry) {
        context.res = appendWebTelemetryHeaders(context.res, session.metrics());
      }
    } finally {
      await managed.close?.();
    }
  };

  const lazyAuth =
    (
      register: (
        context: TContext,
        session: TSession,
      ) => Response | undefined | Promise<Response | undefined>,
    ) =>
    async (
      context: TContext,
      next: () => Promise<void>,
    ): Promise<Response | undefined> => {
      const session = getSession(context);
      const earlyResponse = await register(context, session);
      if (earlyResponse) {
        return earlyResponse;
      }
      await next();
      return undefined;
    };

  const eagerAuth =
    <TData = undefined>(
      eagerConfig: HonoEagerAuthConfig<TContext, TSession, TData> = {},
    ) =>
    async (
      context: TContext,
      next: () => Promise<void>,
    ): Promise<Response | undefined> => {
      const session = getSession(context);
      const loadFn = eagerConfig.load;
      const outcome = await session.verifyContextGuards<TData>({
        ...(loadFn ? { load: () => loadFn(context, session) } : {}),
        ...(eagerConfig.followUpBudget
          ? { followUpBudget: eagerConfig.followUpBudget }
          : {}),
        ...(eagerConfig.retainGuardsForFollowUp !== undefined
          ? { retainGuardsForFollowUp: eagerConfig.retainGuardsForFollowUp }
          : {}),
      });

      if (!outcome.ok) {
        return buildGuardFailureWebResponse(
          outcome.failedGuards,
          eagerConfig.mapGuardFailure ?? config.mapGuardFailure,
        );
      }

      eagerConfig.onVerified?.(context, outcome.data);
      await next();
      return undefined;
    };

  const errorHandler = singleTripHonoErrorHandler<TContext>(
    config.mapGuardFailure ? { mapGuardFailure: config.mapGuardFailure } : undefined,
  );

  return {
    middleware,
    getSession,
    lazyAuth,
    eagerAuth,
    errorHandler,
  };
}
