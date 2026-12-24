import { GuardRejectedError } from "../../core/errors/guard-rejected-error.ts";
import type { GuardCapableSession } from "../../core/interfaces/guard-capable-session.ts";
import type { GuardFailureMapper } from "../../core/types/guard-failure-mapper.ts";
import {
  appendWebTelemetryHeaders,
  buildGuardFailureWebResponse,
  normalizeManagedSession,
} from "../shared/http-telemetry.ts";
import type { IttyRouterLike } from "./interfaces/itty-router-like.ts";
import type { IttyEagerAuthConfig } from "./types/itty-eager-auth-config.ts";
import type { IttySingleTripToolkit } from "./types/itty-single-trip-toolkit.ts";
import type { IttyWrapperConfig } from "./types/itty-wrapper-config.ts";

function normalizeIttyResponse(rawResult: unknown): Response {
  if (rawResult instanceof Response) {
    return rawResult;
  }
  if (rawResult === undefined) {
    return new Response("Not Found", { status: 404 });
  }
  return Response.json(rawResult);
}

function createBoundIttyEagerAuth<
  TRequest extends object,
  TEnv,
  TSession extends GuardCapableSession,
  TData = undefined,
>(
  getSession: (request: object) => TSession,
  defaultMapper: GuardFailureMapper | undefined,
  eagerConfig: IttyEagerAuthConfig<TRequest, TEnv, TSession, TData> = {},
): (request: TRequest, env: TEnv, ctx: unknown) => Promise<Response | undefined> {
  return async (
    request: TRequest,
    env: TEnv,
    _ctx: unknown,
  ): Promise<Response | undefined> => {
    const session = getSession(request);
    const loadFn = eagerConfig.load;
    const outcome = await session.verifyContextGuards<TData>({
      ...(loadFn ? { load: () => loadFn(request, session, env) } : {}),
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
        eagerConfig.mapGuardFailure ?? defaultMapper,
      );
    }

    eagerConfig.onVerified?.(request, outcome.data);
    return undefined;
  };
}

export function singleTripIttyErrorHandler(options?: {
  readonly mapGuardFailure?: GuardFailureMapper;
}): (error: unknown) => Response {
  return (error: unknown): Response => {
    if (error instanceof GuardRejectedError) {
      return buildGuardFailureWebResponse(error.failedGuards, options?.mapGuardFailure);
    }
    return Response.json({ code: "internal_error" }, { status: 500 });
  };
}

export function createIttySingleTrip<
  TSession extends GuardCapableSession,
  TRequest extends object = Request,
  TEnv = unknown,
  TCtx = unknown,
>(
  config: IttyWrapperConfig<TSession, TRequest, TEnv, TCtx>,
): IttySingleTripToolkit<TRequest, TEnv, TCtx, TSession> {
  const sessionStore = new WeakMap<object, TSession>();
  const sessionSymbol = Symbol("singletrip.itty.session");
  const emitTelemetry = config.telemetryHeaders ?? true;

  const getSession = (request: object): TSession => {
    const direct = sessionStore.get(request);
    if (direct) {
      return direct;
    }
    const viaProxy = (request as Record<symbol, TSession | undefined>)[sessionSymbol];
    if (viaProxy) {
      return viaProxy;
    }
    throw new Error(
      "No SingleTripSession is bound to this itty-router request. Wrap router execution with toolkit.wrapRouter first.",
    );
  };

  const wrapRouter =
    (router: IttyRouterLike<TRequest, TEnv, TCtx>) =>
    async (request: TRequest, env: TEnv, ctx: TCtx): Promise<Response> => {
      const managed = normalizeManagedSession(
        await config.createSession({ request, env, ctx }),
      );
      const { session } = managed;
      try {
        sessionStore.set(request, session);
        Object.defineProperty(request, sessionSymbol, {
          value: session,
          configurable: true,
          enumerable: false,
        });

        let response: Response;
        try {
          const rawResult = await router.fetch(request, env, ctx);
          response = normalizeIttyResponse(rawResult);
        } catch (error: unknown) {
          if (error instanceof GuardRejectedError) {
            response = buildGuardFailureWebResponse(
              error.failedGuards,
              config.mapGuardFailure,
            );
          } else {
            throw error;
          }
        }

        if (emitTelemetry) {
          return appendWebTelemetryHeaders(response, session.metrics());
        }
        return response;
      } finally {
        await managed.close?.();
      }
    };

  const lazyAuth =
    (
      register: (
        request: TRequest,
        session: TSession,
        env: TEnv,
        ctx: TCtx,
      ) => Response | undefined | Promise<Response | undefined>,
    ) =>
    async (request: TRequest, env: TEnv, ctx: TCtx): Promise<Response | undefined> => {
      const session = getSession(request);
      return register(request, session, env, ctx);
    };

  const eagerAuth = <TData = undefined>(
    eagerConfig: IttyEagerAuthConfig<TRequest, TEnv, TSession, TData> = {},
  ) =>
    createBoundIttyEagerAuth<TRequest, TEnv, TSession, TData>(
      getSession,
      config.mapGuardFailure,
      eagerConfig,
    );

  const errorHandler = singleTripIttyErrorHandler(
    config.mapGuardFailure ? { mapGuardFailure: config.mapGuardFailure } : undefined,
  );

  return {
    wrapRouter,
    getSession,
    lazyAuth,
    eagerAuth,
    errorHandler,
  };
}
