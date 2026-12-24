import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { GuardRejectedError } from "../../src/index.ts";
import type { GuardCapableSession } from "../../src/index.ts";
import { createExpressSingleTrip } from "../../src/http/express/index.ts";
import type { ExpressResponseLike } from "../../src/http/express/index.ts";
import {
  createHonoSingleTrip,
  singleTripHonoErrorHandler,
} from "../../src/http/hono/index.ts";
import type { HonoContextLike } from "../../src/http/hono/index.ts";
import { createIttySingleTrip } from "../../src/http/itty/index.ts";

function managedSession() {
  const session: GuardCapableSession = {
    addContextGuard: vi.fn(),
    verifyContextGuards: () =>
      Promise.resolve({ ok: false, failedGuards: ["auth:token"] }),
    withAdditionalBudget: (_trips, _reason, action) => action(),
    metrics: () => ({
      dialect: "test",
      roundTripsUsed: 0,
      maxRoundTrips: 1,
      statementsExecuted: 0,
      logicalStatements: 0,
      deduplicatedStatements: 0,
      coalescedLookups: 0,
      history: [],
    }),
  };
  return { session, close: vi.fn(() => Promise.resolve()) };
}

function honoContext(): HonoContextLike {
  return {
    req: { raw: new Request("https://example.test/"), header: () => undefined },
    error: undefined,
    res: new Response("OK"),
  };
}

function expressExchange() {
  const request = { headers: {}, header: () => undefined };
  const events = new EventEmitter();
  const headers = new Map<string, string | string[]>();
  const response = {
    headersSent: false,
    writableEnded: false,
    status: vi.fn((_code: number): ExpressResponseLike => response),
    json: vi.fn(),
    setHeader: (name: string, value: string) => headers.set(name, value),
    getHeader: (name: string) => headers.get(name),
    once: (event: "close", listener: () => void) => events.once(event, listener),
    writeHead: vi.fn(),
  };
  return { request, response, headers, events, next: vi.fn() };
}

describe("HTTP adapter errors and managed session cleanup", () => {
  it("Hono closes the session on a rejected handler and keeps the original error", async () => {
    const managed = managedSession();
    const toolkit = createHonoSingleTrip({ createSession: () => managed });
    const context = honoContext();
    const failure = new Error("handler failed");
    expect(() => toolkit.getSession(context)).toThrow("middleware");
    const pending = toolkit.middleware(context, () => {
      expect(toolkit.getSession({ ...context })).toBe(managed.session);
      return Promise.reject(failure);
    });
    await expect(pending).rejects.toBe(failure);
    expect(managed.close).toHaveBeenCalledOnce();
    const response = toolkit.errorHandler(failure, context);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ code: "internal_error" });
    const custom = singleTripHonoErrorHandler({
      onUnhandledError: () => new Response(null, { status: 503 }),
    });
    expect(custom(failure, context).status).toBe(503);
  });

  it("Hono handles a rejected guard from the context before closing", async () => {
    const managed = managedSession();
    const toolkit = createHonoSingleTrip({ createSession: () => managed });
    const context = honoContext();
    await toolkit.middleware(context, () => {
      context.error = new GuardRejectedError(["role:owner"]);
      return Promise.resolve();
    });
    expect(context.error).toBeUndefined();
    expect(context.res.status).toBe(403);
    expect(await context.res.json()).toEqual({
      code: "forbidden",
      failedGuards: ["role:owner"],
    });
    expect(managed.close).toHaveBeenCalledOnce();
  });

  it("itty-router closes on a missing handler, guard rejection, or unexpected failure", async () => {
    const managed = managedSession();
    const toolkit = createIttySingleTrip({ createSession: () => managed });
    const request = new Request("https://example.test/");
    expect(() => toolkit.getSession(request)).toThrow("wrapRouter");
    const notFound = toolkit.wrapRouter({ fetch: () => Promise.resolve(undefined) });
    expect((await notFound(request, {}, {})).status).toBe(404);
    expect(managed.close).toHaveBeenCalledOnce();

    const rejected = new GuardRejectedError(["domain:quota"]);
    const denied = toolkit.wrapRouter({ fetch: () => Promise.reject(rejected) });
    const response = await denied(request, {}, {});
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "precondition_failed",
      failedGuards: ["domain:quota"],
    });
    expect(managed.close).toHaveBeenCalledTimes(2);

    const error = new Error("handler failed");
    const failed = toolkit.wrapRouter({ fetch: () => Promise.reject(error) });
    await expect(failed(request, {}, {})).rejects.toBe(error);
    expect(managed.close).toHaveBeenCalledTimes(3);
    expect(toolkit.errorHandler(error).status).toBe(500);
  });

  it("Express forwards setup and registration errors without continuing a completed response", async () => {
    const { request, response, next } = expressExchange();
    const failure = new Error("setup");
    const broken = createExpressSingleTrip({
      createSession: () => Promise.reject(failure),
    });
    await broken.middleware(request, response, next);
    expect(next).toHaveBeenCalledExactlyOnceWith(failure);

    const toolkit = createExpressSingleTrip({ createSession: managedSession });
    await toolkit.middleware(request, response, next);
    next.mockClear();
    const refused = toolkit.lazyAuth(() => Promise.reject(failure));
    await refused(request, response, next);
    expect(next).toHaveBeenCalledExactlyOnceWith(failure);
    next.mockClear();
    const ended = toolkit.lazyAuth(() => {
      response.writableEnded = true;
    });
    await ended(request, response, next);
    expect(next).not.toHaveBeenCalled();
  });

  it("Express sends the mapped failure once and forwards errors after headers are sent", async () => {
    const { request, response, next, headers } = expressExchange();
    const toolkit = createExpressSingleTrip({ createSession: managedSession });
    await toolkit.middleware(request, response, next);
    next.mockClear();
    await toolkit.eagerAuth()(request, response, next);
    expect(response.status).toHaveBeenCalledExactlyOnceWith(401);
    expect(response.json).toHaveBeenCalledExactlyOnceWith({
      code: "unauthorized",
      failedGuards: ["auth:token"],
    });
    expect(next).not.toHaveBeenCalled();
    headers.set("server-timing", ["cache;dur=2", "app;dur=3"]);
    response.writeHead();
    response.headersSent = true;
    const rejected = new GuardRejectedError(["role:owner"]);
    toolkit.errorHandler(rejected, request, response, next);
    expect(next).toHaveBeenCalledExactlyOnceWith(rejected);
    expect(response.json).toHaveBeenCalledOnce();
    expect(headers.get("server-timing")).toMatch(/^cache;dur=2, app;dur=3, singletrip;/u);
  });

  it.each(["throw", "reject"])(
    "Express contains cleanup failures on close (%s)",
    async (mode) => {
      const { request, response, next, events } = expressExchange();
      const close = vi.fn(() => {
        const error = new Error("cleanup failed");
        if (mode === "throw") {
          throw error;
        }
        return Promise.reject(error);
      });
      const toolkit = createExpressSingleTrip({
        createSession: () => ({ session: managedSession().session, close }),
      });
      await toolkit.middleware(request, response, next);
      expect(close).not.toHaveBeenCalled();
      expect(() => events.emit("close")).not.toThrow();
      events.emit("close");
      await Promise.resolve();
      expect(close).toHaveBeenCalledOnce();
      expect(next).toHaveBeenCalledExactlyOnceWith();
    },
  );
});
