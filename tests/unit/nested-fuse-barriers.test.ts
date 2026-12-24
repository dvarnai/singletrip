import { SingleTripPgClient } from "singletrip/pg";
import { describe, expect, it, vi } from "vitest";
import { transformSingleTripFused } from "../../src/compiler/index.ts";
import {
  executeCompiledFusePlan,
  fused,
  SingleTripCoordinator,
  UnfusableBarrierError,
} from "../../src/index.ts";
import type { UnifiedFusePlanSpec } from "../../src/index.ts";

function request() {
  const mutate = vi.fn(() =>
    Promise.resolve({ ok: true, failedGuards: [], stepRows: {} }),
  );
  const dispatch = vi.fn((plan: UnifiedFusePlanSpec) =>
    Promise.resolve({
      ok: true,
      failedGuards: [],
      stepRows: Object.fromEntries(plan.steps.map((step) => [step.id, []])),
    }),
  );
  const coordinator = new SingleTripCoordinator({
    dialectName: "test",
    capabilities: {
      supportsReadFusion: true,
      supportsAtomicMutationPlan: true,
      supportsReturning: true,
      supportsUnifiedFusePlan: true,
    },
    executeUnifiedPlan: dispatch,
    executeReadBatch() {
      throw new Error("Expected a compiled read");
    },
    executeMutationPlan: mutate,
  });
  const effect = vi.fn(() => Promise.resolve("sent"));
  const service = new Workflow(coordinator, effect);
  const client = new SingleTripPgClient(coordinator);
  return { coordinator, dispatch, effect, service, client, mutate };
}

function read(coordinator: SingleTripCoordinator) {
  return coordinator.enqueueRead({
    label: "lookup",
    payload: { sql: "SELECT 1 WHERE FALSE", params: [] },
    decodeRows: (rows) => rows,
  });
}

// Private fields force late binding through the ambient plan.
class Workflow {
  readonly #coordinator: SingleTripCoordinator;
  readonly #notify: () => Promise<string>;

  public constructor(coordinator: SingleTripCoordinator, notify: () => Promise<string>) {
    this.#coordinator = coordinator;
    this.#notify = notify;
  }

  @fused
  public async barrierOnly() {
    return await /* @singletrip-barrier */ this.#notify();
  }

  @fused
  public async leading() {
    await /* @singletrip-barrier */ this.#notify();
    return await /* @singletrip-replayable */ read(this.#coordinator);
  }

  @fused({ maxStages: 2 })
  public async between() {
    await /* @singletrip-replayable */ read(this.#coordinator);
    await /* @singletrip-barrier */ this.#notify();
    return await /* @singletrip-replayable */ read(this.#coordinator);
  }

  @fused
  public async trailing() {
    const rows = await /* @singletrip-replayable */ read(this.#coordinator);
    await /* @singletrip-barrier */ this.#notify();
    return rows;
  }

  @fused
  public async beforeBinding() {
    return await /* @singletrip-replayable */ this.barrierOnly();
  }
}

async function duringCapture(
  coordinator: SingleTripCoordinator,
  inner: () => Promise<unknown>,
) {
  "use singletrip";
  await /* @singletrip-replayable */ read(coordinator);
  return await /* @singletrip-replayable */ inner();
}

async function duringReplay(
  coordinator: SingleTripCoordinator,
  inner: () => Promise<unknown>,
) {
  // The compiler now rejects opaque conditional returns. Also exercise the
  // runtime boundary for plans emitted by earlier compiler versions.
  return executeCompiledFusePlan(undefined, [coordinator], {
    targetName: "duringReplay",
    hasWrites: false,
    hasReplayOnlyGuard: true,
    async execute(_this, _args, helper) {
      const rows = await read(coordinator);
      if (!helper.isCapturing && rows.length === 0) {
        return inner();
      }
      return rows;
    },
  });
}

async function notifyThenRead(
  coordinator: SingleTripCoordinator,
  notify: () => Promise<string>,
) {
  "use singletrip";
  await /* @singletrip-barrier */ notify();
  return await /* @singletrip-replayable */ read(coordinator);
}

async function updateLocal(coordinator: SingleTripCoordinator) {
  "use singletrip: maxStages=2";
  let local = 0;
  let { value: offset } = { value: 2 };
  const first = await /* @singletrip-replayable */ read(coordinator);
  /* @singletrip-barrier */ local++;
  /* @singletrip-barrier */ offset += local;
  const second = await /* @singletrip-replayable */ read(coordinator);
  return { local, offset, first, second };
}

function gate() {
  let release: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, pending };
}

async function compiledWrite(client: SingleTripPgClient) {
  "use singletrip";
  return client.query("UPDATE counter SET value = value + 1 RETURNING value");
}

async function composedWrite(
  coordinator: SingleTripCoordinator,
  invoke: () => Promise<unknown>,
) {
  "use singletrip";
  await /* @singletrip-replayable */ read(coordinator);
  return await /* @singletrip-replayable write */ invoke();
}

describe("A compiled stage binds to one coordinator", () => {
  for (const [phase, outer, trips] of [
    ["capture", duringCapture, 0],
    ["replay", duringReplay, 1],
  ] as const) {
    it(`does not let a helper submit a second plan during ${phase}`, async () => {
      const { coordinator, dispatch } = request();
      const invoke = () =>
        coordinator.executeUnifiedFusePlan({
          steps: [
            {
              kind: "write",
              id: "w",
              label: "inc",
              payload: { sql: "UPDATE counter SET value=value+1", params: [] },
              hasReturning: false,
              resultMode: "object",
              decodeRows: (rows) => rows,
            },
          ],
          sequence: [{ type: "step", id: "w" }],
          guards: [],
        });
      await expect(outer(coordinator, invoke)).rejects.toBeInstanceOf(
        UnfusableBarrierError,
      );
      expect(dispatch).toHaveBeenCalledTimes(trips);
      expect(coordinator.metrics().roundTripsUsed).toBe(trips);
    });

    it.each(["raw write", "compiled write", "read", "unified plan"])(
      `blocks a second coordinator's %s during ${phase}`,
      async (kind) => {
        const first = request();
        const other = request();
        const invoke = () => {
          if (kind === "raw write") {
            return other.client.query("UPDATE counter SET value = 2 RETURNING value");
          }
          if (kind === "compiled write") {
            return compiledWrite(other.client);
          }
          if (kind === "read") {
            return read(other.coordinator);
          }
          return other.coordinator.executeUnifiedFusePlan({
            steps: [],
            guards: [],
            sequence: [],
          });
        };
        await expect(outer(first.coordinator, invoke)).rejects.toBeInstanceOf(
          UnfusableBarrierError,
        );
        expect(first.dispatch).toHaveBeenCalledTimes(trips);
        expect(other.dispatch).not.toHaveBeenCalled();
        expect(other.mutate).not.toHaveBeenCalled();
        expect(other.coordinator.metrics().roundTripsUsed).toBe(0);
        expect(other.coordinator.isInsideFusePlan).toBe(false);
        expect(first.coordinator.isInsideFusePlan).toBe(false);
      },
    );
  }

  it("does not join another request's in-flight plan", async () => {
    const first = request();
    const other = request();
    const pause = gate();
    const active = executeCompiledFusePlan(undefined, [other.coordinator], {
      targetName: "unrelated",
      hasWrites: true,
      execute: () => pause.pending,
    });
    try {
      await expect(
        duringCapture(first.coordinator, () => compiledWrite(other.client)),
      ).rejects.toBeInstanceOf(UnfusableBarrierError);
      expect(other.coordinator.isInsideFusePlan).toBe(true);
    } finally {
      pause.release();
      await active;
    }
    expect(first.dispatch).not.toHaveBeenCalled();
    expect(other.dispatch).not.toHaveBeenCalled();
    expect(other.mutate).not.toHaveBeenCalled();
  });

  it("keeps a compiled helper on its caller's coordinator in one trip", async () => {
    const { coordinator, client, dispatch, mutate } = request();
    await composedWrite(coordinator, () => compiledWrite(client));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0].steps.map((step) => step.kind)).toEqual([
      "read",
      "write",
    ]);
    expect(mutate).not.toHaveBeenCalled();
  });
});

describe("Compiled barriers must run outside any active plan", () => {
  it("carries a barrier's changes to mutable bindings into the next stage", async () => {
    const { coordinator, dispatch } = request();
    await expect(updateLocal(coordinator)).resolves.toEqual({
      local: 1,
      offset: 3,
      first: [],
      second: [],
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(coordinator.metrics().roundTripsUsed).toBe(2);
  });

  it("preserves var and const declarations when exporting stage results", () => {
    const { code } = transformSingleTripFused(`
      async function load() {
        "use singletrip";
        var [count] = [0];
        const rows = await /* @singletrip-replayable */ read();
        /* @singletrip-barrier */ count++;
        return { count, rows };
      }
    `);
    expect(code).toContain("var { count } = __stStage0;");
    expect(code).toContain("const { rows } = __stStage0;");
  });

  for (const [phase, outer, trips] of [
    ["capture", duringCapture, 0],
    ["replay", duringReplay, 1],
  ] as const) {
    it.each(["barrierOnly", "leading", "between", "trailing"] as const)(
      `blocks %s during ${phase} before any nested work`,
      async (method) => {
        const { coordinator, dispatch, effect, service } = request();
        await expect(outer(coordinator, () => service[method]())).rejects.toThrow(
          /nested-fuse-barriers\.test\.ts:\d+: .*outermost/u,
        );
        expect(effect).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledTimes(trips);
        expect(coordinator.metrics().roundTripsUsed).toBe(trips);
        expect(coordinator.isInsideFusePlan).toBe(false);
      },
    );

    it(`blocks a nested method with a different coordinator during ${phase}`, async () => {
      const first = request();
      const other = request();
      await expect(
        outer(first.coordinator, () => notifyThenRead(other.coordinator, other.effect)),
      ).rejects.toBeInstanceOf(UnfusableBarrierError);
      expect(first.dispatch).toHaveBeenCalledTimes(trips);
      expect(other.dispatch).not.toHaveBeenCalled();
      expect(other.effect).not.toHaveBeenCalled();
      expect(other.coordinator.isInsideFusePlan).toBe(false);
    });
  }

  it("blocks barriers before the outer plan has bound a coordinator", async () => {
    const { service, effect, dispatch } = request();
    await expect(service.beforeBinding()).rejects.toBeInstanceOf(UnfusableBarrierError);
    expect(effect).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["barrierOnly", 0],
    ["leading", 1],
    ["between", 2],
    ["trailing", 1],
  ] as const)("runs %s once at the top level", async (method, trips) => {
    const { service, effect, dispatch, coordinator } = request();
    const result = await service[method]();
    expect(result).toEqual(trips === 0 ? "sent" : []);
    expect(effect).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(trips);
    expect(coordinator.metrics().roundTripsUsed).toBe(trips);
  });

  it("isolates overlapping calls and restores context when joining through a coordinator", async () => {
    const first = request();
    const other = request();
    const pause = gate();
    const active = executeCompiledFusePlan(undefined, [first.coordinator], {
      targetName: "paused",
      hasWrites: false,
      execute: () => pause.pending,
    });
    try {
      await expect(
        notifyThenRead(first.coordinator, first.effect),
      ).rejects.toBeInstanceOf(UnfusableBarrierError);
      await expect(
        duringCapture(first.coordinator, () => first.service.barrierOnly()),
      ).rejects.toBeInstanceOf(UnfusableBarrierError);
      await expect(notifyThenRead(other.coordinator, other.effect)).resolves.toEqual([]);
      expect(other.effect).toHaveBeenCalledTimes(1);
      expect(first.effect).not.toHaveBeenCalled();
    } finally {
      pause.release();
      await active;
    }
  });

  it("ignores an inherited async context after its plan has released", async () => {
    const { service, effect } = request();
    const pause = gate();
    const result = await executeCompiledFusePlan(undefined, [], {
      targetName: "beforeRelease",
      hasWrites: false,
      execute: () =>
        Promise.resolve({ later: pause.pending.then(() => service.barrierOnly()) }),
    });
    pause.release();
    await expect(result.later).resolves.toBe("sent");
    expect(effect).toHaveBeenCalledTimes(1);
  });
});
