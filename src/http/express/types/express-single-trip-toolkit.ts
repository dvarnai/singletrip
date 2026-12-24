import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";
import type { ExpressRequestLike } from "../interfaces/express-request-like.ts";
import type { ExpressResponseLike } from "../interfaces/express-response-like.ts";
import type { ExpressEagerAuthConfig } from "./express-eager-auth-config.ts";
import type { ExpressNextLike } from "./express-next-like.ts";

export type ExpressSingleTripToolkit<
  TSession extends GuardCapableSession,
  TRequest extends ExpressRequestLike = ExpressRequestLike,
> = {
  readonly middleware: (
    request: TRequest,
    response: ExpressResponseLike,
    next: ExpressNextLike,
  ) => Promise<void>;
  readonly getSession: (request: object) => TSession;
  readonly lazyAuth: (
    register: (
      request: TRequest,
      response: ExpressResponseLike,
      session: TSession,
    ) => void | Promise<void>,
  ) => (
    request: TRequest,
    response: ExpressResponseLike,
    next: ExpressNextLike,
  ) => Promise<void>;
  readonly eagerAuth: <TData = undefined>(
    config?: ExpressEagerAuthConfig<TSession, TData, TRequest>,
  ) => (
    request: TRequest,
    response: ExpressResponseLike,
    next: ExpressNextLike,
  ) => Promise<void>;
  readonly errorHandler: (
    error: unknown,
    request: ExpressRequestLike,
    response: ExpressResponseLike,
    next: ExpressNextLike,
  ) => void;
};
