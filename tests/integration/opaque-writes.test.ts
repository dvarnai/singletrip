import type { PgSingleTripSession, PgPoolLike } from "singletrip/pg";
import { describe, expect, it } from "vitest";
import { createPgSession } from "../../src/connectors/pg/index.ts";
import { UnfusableBarrierError } from "../../src/index.ts";
import { usePostgres } from "../fixtures/postgres.ts";
import { RecordingPgClient } from "../fixtures/recording-pg-client.ts";

function denied(_row: unknown) {
  return true;
}

async function hiddenWrite(request: PgSingleTripSession, apply: () => Promise<unknown>) {
  "use singletrip";
  const member = await request.db.query("SELECT false AS allowed");
  if (/* @singletrip-replayable */ denied(member)) {
    throw new Error("denied");
  }
  await /* @singletrip-replayable */ apply();
}

async function guardedRead(request: PgSingleTripSession) {
  "use singletrip";
  const member = await request.db.query("SELECT false AS allowed");
  if (/* @singletrip-replayable */ denied(member)) {
    throw new Error("denied");
  }
  return member;
}

async function outerWrite(request: PgSingleTripSession) {
  "use singletrip";
  await /* @singletrip-replayable */ guardedRead(request);
  return request.db.query("UPDATE counter SET value = value + 1 RETURNING value");
}

async function opaqueSnapshot(
  request: PgSingleTripSession,
  apply: () => Promise<unknown>,
) {
  "use singletrip";
  await /* @singletrip-replayable */ apply();
  return request.db.query("SELECT value FROM counter");
}

async function staged(request: PgSingleTripSession, apply: () => Promise<unknown>) {
  "use singletrip: maxStages=2";
  await /* @singletrip-replayable write */ apply();
  return request.db.query("SELECT value FROM counter");
}

async function refused(
  request: PgSingleTripSession,
  repo: { insert: () => Promise<unknown> },
) {
  "use singletrip: maxStages=2";
  const member = await request.db.query("SELECT false AS allowed");
  if (/* @singletrip-replayable */ denied(member)) {
    throw new Error("denied");
  }
  return /* @singletrip-replayable */ repo.insert();
}

async function explicitMutation(request: PgSingleTripSession, allowed: boolean) {
  "use singletrip";
  return request.mutate({
    guards: { eligible: { sql: "SELECT 1 WHERE $1::boolean", params: [allowed] } },
    steps: {
      inc: request.step.raw({
        kind: "update",
        unguarded: {
          sql: "UPDATE counter SET value=value+1 RETURNING value",
          params: [],
        },
      }),
    },
  });
}

async function injectedPool(pool: PgPoolLike) {
  "use singletrip";
  return pool.query("SELECT 17 AS answer");
}

describe("Write protection across helper boundaries", () => {
  const { requirePool } = usePostgres(
    "CREATE TABLE counter(value integer); INSERT INTO counter VALUES(0);",
  );

  function setup() {
    const client = new RecordingPgClient(requirePool());
    const session = createPgSession({ client });
    const apply = () =>
      session.db.query("UPDATE counter SET value = value + 1 RETURNING value");
    return { client, session, apply };
  }

  it.each([false, true])(
    "replays the actual guarded mutation result for allowed=%s",
    async (allowed) => {
      await requirePool().query("UPDATE counter SET value=0");
      const { client, session } = setup();
      const result = await explicitMutation(session, allowed);
      expect(result).toEqual(
        allowed
          ? { ok: true, results: { inc: [{ value: 1 }] } }
          : { ok: false, failedGuards: ["eligible"] },
      );
      expect((await requirePool().query("SELECT value FROM counter")).rows).toEqual([
        { value: Number(allowed) },
      ]);
      expect(client.queries).toHaveLength(1);
    },
  );

  it("requires the actual session facade for a structurally typed pool", async () => {
    const { client, session } = setup();
    let calls = 0;
    const fake = {
      query: () => {
        calls++;
      },
    } as unknown as PgPoolLike;
    await expect(injectedPool(fake)).rejects.toThrow(/client bound/u);
    expect(calls).toBe(0);
    expect((await injectedPool(session.db.asPgPool())).rows).toEqual([{ answer: 17 }]);
    expect(client.queries).toHaveLength(1);
  });

  it("performs an explicit write and a fresh read on two authorized trips", async () => {
    await requirePool().query("UPDATE counter SET value=0");
    const { client, session, apply } = setup();
    expect((await staged(session, apply)).rows).toEqual([{ value: 1 }]);
    expect(client.queries).toHaveLength(2);
  });

  it("stops a staged repository mutation at a denied JS guard", async () => {
    await requirePool().query("UPDATE counter SET value=0");
    const { client, session, apply } = setup();
    await expect(refused(session, { insert: apply })).rejects.toThrow("denied");
    expect((await requirePool().query("SELECT value FROM counter")).rows).toEqual([
      { value: 0 },
    ]);
    expect(client.queries).toHaveLength(1);
  });

  it.each(
    [hiddenWrite, outerWrite, opaqueSnapshot].map((invoke) => ({
      name: invoke.name,
      invoke,
    })),
  )("rejects unsafe capture before dispatch in $name", async ({ invoke }) => {
    await requirePool().query("UPDATE counter SET value=0");
    const { client, session, apply } = setup();
    const result = await invoke(session, apply).catch((error: unknown) => error);
    expect((await requirePool().query("SELECT value FROM counter")).rows).toEqual([
      { value: 0 },
    ]);
    expect(result).toBeInstanceOf(UnfusableBarrierError);
    expect(client.queries).toHaveLength(0);
    expect(session.metrics().roundTripsUsed).toBe(0);
  });
});
