import assert from "node:assert/strict";
import { defaultGuardFailureMapper, GuardRejectedError } from "singletrip";
import type { InferDatabaseSession } from "singletrip";
import {
  createExpressSingleTrip,
  singleTripExpressErrorHandler,
} from "singletrip/express";
import type { ExpressResponseLike } from "singletrip/express";
import { createHonoSingleTrip, singleTripHonoErrorHandler } from "singletrip/hono";
import type { HonoContextLike } from "singletrip/hono";
import { createIttySingleTrip, singleTripIttyErrorHandler } from "singletrip/itty";
import { createPgSession, pgSql } from "singletrip/pg";
import { guardFailureResponse } from "./auth.mjs";

function createSession() {
  return createPgSession({ client: { query: async () => ({ rows: [] }) } });
}

function register(session: InferDatabaseSession<typeof createSession>) {
  session.addContextGuard("auth:session_active", pgSql`SELECT 1 WHERE false`);
}

const request = new Request("https://example.test/");
const context: HonoContextLike = {
  req: { raw: request, header: () => undefined },
  error: undefined,
  res: new Response(),
};
const hono = createHonoSingleTrip({ createSession });
await hono.middleware(context, async () => {
  register(hono.getSession(context));
  const rejected = await hono.eagerAuth()(context, () =>
    assert.fail("Guard must reject"),
  );
  assert.equal(rejected?.status, 401);
});
assert.equal(context.res.headers.get("x-singletrip-rtt"), "1");

const itty = createIttySingleTrip({ createSession });
const handle = itty.wrapRouter({
  async fetch(req) {
    register(itty.getSession(req));
    return itty.eagerAuth()(req, {}, {});
  },
});
const response = await handle(request, {}, {});
assert.equal(response.status, 401);
assert.equal(response.headers.get("x-singletrip-rtt"), "1");

const express = createExpressSingleTrip({ createSession });
const req = { headers: {}, header: () => undefined };
let status = 0;
const res: ExpressResponseLike = {
  headersSent: false,
  writableEnded: false,
  setHeader: () => undefined,
  getHeader: () => undefined,
  status(code) {
    status = code;
    return this;
  },
  json: () => undefined,
  once: () => undefined,
};
await express.middleware(req, res, (error) => assert.ifError(error));
await express.lazyAuth((_, __, session) => register(session))(req, res, (error) =>
  assert.ifError(error),
);
await express.eagerAuth()(req, res, () => assert.fail("Guard must reject"));
assert.equal(status, 401);

for (const name of ["auth:session_active", "auth:role", "domain:quota"]) {
  const error = new GuardRejectedError([name]);
  const expected = guardFailureResponse(error.failedGuards).status;
  assert.equal(defaultGuardFailureMapper([name]).status, expected);
  assert.equal(singleTripHonoErrorHandler()(error, context).status, expected);
  assert.equal(singleTripIttyErrorHandler()(error).status, expected);
  singleTripExpressErrorHandler()(error, req, res, () => assert.fail("Guard must map"));
  assert.equal(status, expected);
}
