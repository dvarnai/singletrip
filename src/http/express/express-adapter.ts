import { GuardRejectedError } from "../../core/errors/guard-rejected-error.ts";
import { defaultGuardFailureMapper } from "../../core/guard-outcomes.ts";
import type { GuardCapableSession } from "../../core/interfaces/guard-capable-session.ts";
import type { GuardFailureMapper } from "../../core/types/guard-failure-mapper.ts";
import {
  formatSingleTripServerTiming,
  normalizeManagedSession,
} from "../shared/http-telemetry.ts";
import type { ExpressRequestLike } from "./interfaces/express-request-like.ts";
import type { ExpressResponseLike } from "./interfaces/express-response-like.ts";
import type { ExpressEagerAuthConfig } from "./types/express-eager-auth-config.ts";
import type { ExpressMiddlewareConfig } from "./types/express-middleware-config.ts";
import type { ExpressNextLike } from "./types/express-next-like.ts";
import type { ExpressSingleTripToolkit } from "./types/express-single-trip-toolkit.ts";

async function closeExpressSession(close: () => void | Promise<void>): Promise<void> {
  try {
    await close();
  } catch {
    // The response has closed. Neither a throw nor a rejection can go to next().
  }
}

function attachExpressTelemetryHook(
  response: ExpressResponseLike,
  session: GuardCapableSession,
): void {
  const rawServerResponse = response as unknown as {
    writeHead?: (...args: unknown[]) => unknown;
  };
  const originalWriteHead = rawServerResponse.writeHead;
  if (typeof originalWriteHead !== "function") {
    return;
  }

  let applied = false;
  rawServerResponse.writeHead = (...args: unknown[]): unknown => {
    if (!applied && !response.headersSent) {
      applied = true;
      const metrics = session.metrics();
      response.setHeader("x-singletrip-rtt", String(metrics.roundTripsUsed));
      const timing = formatSingleTripServerTiming(metrics);
      const existing = response.getHeader("server-timing");
      const combined =
        typeof existing === "string" && existing.length > 0
          ? `${existing}, ${timing}`
          : Array.isArray(existing) && existing.length > 0
            ? `${existing.join(", ")}, ${timing}`
            : timing;
      response.setHeader("server-timing", combined);
    }
    return originalWriteHead.apply(response, args);
  };
}

function createBoundExpressEagerAuth<
  TSession extends GuardCapableSession,
  TRequest extends ExpressRequestLike,
  TData = undefined,
>(
  getSession: (request: object) => TSession,
  defaultMapper: GuardFailureMapper | undefined,
  eagerConfig: ExpressEagerAuthConfig<TSession, TData, TRequest> = {},
): (
  request: TRequest,
  response: ExpressResponseLike,
  next: ExpressNextLike,
) => Promise<void> {
  const mapper =
    eagerConfig.mapGuardFailure ?? defaultMapper ?? defaultGuardFailureMapper;

  return async (
    request: TRequest,
    response: ExpressResponseLike,
    next: ExpressNextLike,
  ): Promise<void> => {
    try {
      const session = getSession(request);
      const loadFn = eagerConfig.load;
      const outcome = await session.verifyContextGuards<TData>({
        ...(loadFn ? { load: () => loadFn(request, session) } : {}),
        ...(eagerConfig.followUpBudget
          ? { followUpBudget: eagerConfig.followUpBudget }
          : {}),
        ...(eagerConfig.retainGuardsForFollowUp !== undefined
          ? { retainGuardsForFollowUp: eagerConfig.retainGuardsForFollowUp }
          : {}),
      });

      if (!outcome.ok) {
        const resolution = mapper(outcome.failedGuards);
        response.status(resolution.status).json({
          code: resolution.code,
          failedGuards: resolution.failedGuards,
        });
        return;
      }

      eagerConfig.onVerified?.(request, outcome.data);
      next();
    } catch (error: unknown) {
      next(error);
    }
  };
}

export function singleTripExpressErrorHandler(options?: {
  readonly mapGuardFailure?: GuardFailureMapper;
}): (
  error: unknown,
  request: ExpressRequestLike,
  response: ExpressResponseLike,
  next: ExpressNextLike,
) => void {
  const mapper = options?.mapGuardFailure ?? defaultGuardFailureMapper;

  return (
    error: unknown,
    _request: ExpressRequestLike,
    response: ExpressResponseLike,
    next: ExpressNextLike,
  ): void => {
    if (error instanceof GuardRejectedError && !response.headersSent) {
      const resolution = mapper(error.failedGuards);
      response.status(resolution.status).json({
        code: resolution.code,
        failedGuards: resolution.failedGuards,
      });
      return;
    }
    next(error);
  };
}

export function createExpressSingleTrip<
  TSession extends GuardCapableSession,
  TRequest extends ExpressRequestLike = ExpressRequestLike,
>(
  config: ExpressMiddlewareConfig<TSession, TRequest>,
): ExpressSingleTripToolkit<TSession, TRequest> {
  const sessionStore = new WeakMap<object, TSession>();
  const emitTelemetry = config.telemetryHeaders ?? true;

  const getSession = (request: object): TSession => {
    const found = sessionStore.get(request);
    if (!found) {
      throw new Error(
        "No SingleTripSession is bound to this Express request. Register toolkit.middleware first.",
      );
    }
    return found;
  };

  const middleware = async (
    request: TRequest,
    response: ExpressResponseLike,
    next: ExpressNextLike,
  ): Promise<void> => {
    try {
      const managed = normalizeManagedSession(await config.createSession(request));
      sessionStore.set(request, managed.session);

      if (emitTelemetry) {
        attachExpressTelemetryHook(response, managed.session);
      }

      if (managed.close) {
        const closeFn = managed.close;
        response.once("close", () => {
          void closeExpressSession(closeFn);
        });
      }

      next();
    } catch (error: unknown) {
      next(error);
    }
  };

  const lazyAuth =
    (
      register: (
        request: TRequest,
        response: ExpressResponseLike,
        session: TSession,
      ) => void | Promise<void>,
    ) =>
    async (
      request: TRequest,
      response: ExpressResponseLike,
      next: ExpressNextLike,
    ): Promise<void> => {
      try {
        const session = getSession(request);
        await register(request, response, session);
        if (!response.headersSent && !response.writableEnded) {
          next();
        }
      } catch (error: unknown) {
        next(error);
      }
    };

  const eagerAuth = <TData = undefined>(
    eagerConfig: ExpressEagerAuthConfig<TSession, TData, TRequest> = {},
  ) =>
    createBoundExpressEagerAuth<TSession, TRequest, TData>(
      getSession,
      config.mapGuardFailure,
      eagerConfig,
    );

  const errorHandler = singleTripExpressErrorHandler(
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
