import {
  barrier,
  executeCompiledFusePlan,
  fused,
  replayable,
  SingleTripCoordinator,
  UnfusableBarrierError,
  UntransformedFuseError,
} from "singletrip";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

@replayable
class Repository<T> {
  readonly #value: T;

  public constructor(value: T) {
    this.#value = value;
  }

  @replayable()
  public read(this: Repository<T>): T {
    return this.#value;
  }

  @replayable({ writes: true })
  public async write(): Promise<T> {
    return await Promise.resolve(this.#value);
  }

  @replayable({ writes: false })
  public static echo<U>(value: U): U {
    return value;
  }
}

@replayable()
class Effects {
  public readonly called = vi.fn();

  @barrier
  public send<T>(this: Effects, value: T): T {
    this.called(value);
    return value;
  }

  @barrier()
  public async publish(value: string) {
    this.called(value);
    return await Promise.resolve(value);
  }

  @replayable
  public indirect() {
    return this.publish("hidden");
  }
}

@fused
class Workflow {
  @replayable
  public async read() {
    return await Promise.resolve(1);
  }

  @replayable({ writes: true })
  public async write() {
    return await Promise.resolve(2);
  }

  @barrier
  public async send() {
    return await Promise.resolve(3);
  }

  public async ordinary() {
    return await Promise.resolve(4);
  }
}

function coordinator() {
  return new SingleTripCoordinator({
    dialectName: "stub",
    capabilities: {
      supportsReadFusion: true,
      supportsAtomicMutationPlan: true,
      supportsReturning: true,
    },
    executeReadBatch() {
      throw new Error("Unexpected read");
    },
    executeMutationPlan() {
      throw new Error("Unexpected write");
    },
  });
}

describe("runtime replay contracts", () => {
  it("preserves generic classes, private state, static methods and return types", async () => {
    const row = { id: 1 };
    const repository = new Repository(row);
    expectTypeOf(repository.read()).toEqualTypeOf<typeof row>();
    expectTypeOf(repository.write()).toEqualTypeOf<Promise<typeof row>>();
    expectTypeOf(Repository.echo(row)).toEqualTypeOf<typeof row>();
    expect(repository.read()).toBe(row);
    expect(await repository.write()).toBe(row);
    expect(Repository.echo(row)).toBe(row);
  });

  it("preserves the method receiver, exact return value and synchronous behavior", async () => {
    const effects = new Effects();
    const pending = Promise.resolve("hello");
    const returned = effects.send(pending);
    expectTypeOf(returned).toEqualTypeOf<Promise<string>>();
    expect(returned).toBe(pending);
    expect(effects.called).toHaveBeenCalledWith(pending);
    expect(effects.send(7)).toBe(7);
    await expect(effects.publish("ok")).resolves.toBe("ok");
    expect(effects.called).toHaveBeenCalledTimes(3);
  });

  it("lets explicit async helpers opt out of class-wide fusion", async () => {
    const service = new Workflow();
    await expect(service.read()).resolves.toBe(1);
    await expect(service.write()).resolves.toBe(2);
    await expect(service.send()).resolves.toBe(3);
    await expect(service.ordinary()).rejects.toBeInstanceOf(UntransformedFuseError);
  });

  it("blocks an indirect barrier during capture before a coordinator is bound", async () => {
    const effects = new Effects();
    await expect(
      executeCompiledFusePlan(undefined, [], {
        targetName: "capture",
        hasWrites: false,
        execute: () => effects.indirect(),
      }),
    ).rejects.toBeInstanceOf(UnfusableBarrierError);
    expect(effects.called).not.toHaveBeenCalled();
    await expect(effects.indirect()).resolves.toBe("hidden");
    expect(effects.called).toHaveBeenCalledOnce();
  });

  it("blocks a synchronous barrier reached only during replay", async () => {
    const effects = new Effects();
    const phases: boolean[] = [];
    await expect(
      executeCompiledFusePlan(undefined, [coordinator()], {
        targetName: "replay",
        hasWrites: false,
        execute(_receiver, _args, helper) {
          phases.push(helper.isCapturing);
          return Promise.resolve(helper.isCapturing ? 0 : effects.send(1));
        },
      }),
    ).rejects.toBeInstanceOf(UnfusableBarrierError);
    expect(phases).toEqual([true, false]);
    expect(effects.called).not.toHaveBeenCalled();
  });

  it("rejects conflicting method contracts in either order", () => {
    expect(() => {
      class Conflicting {
        @barrier
        @replayable
        public send() {
          return 1;
        }
      }
      return Conflicting;
    }).toThrow(TypeError);
    expect(() => {
      class Conflicting {
        @replayable({ writes: true })
        @barrier()
        public send() {
          return 1;
        }
      }
      return Conflicting;
    }).toThrow(TypeError);
  });

  it("rejects repeated class annotations", () => {
    expect(() => {
      @replayable()
      @replayable
      class Duplicate {
        public readonly id = 1;
      }
      return Duplicate;
    }).toThrow(TypeError);
  });

  it("rejects malformed decorator options and invalid JavaScript targets", () => {
    for (const options of [{}, { writes: "yes" }, { writes: true, extra: true }]) {
      expect(() => {
        Reflect.apply(replayable, undefined, [options]);
      }).toThrow(TypeError);
    }
    expect(() => {
      Reflect.apply(barrier, undefined, [{}]);
    }).toThrow(TypeError);
    const methodOnly = [barrier, replayable({ writes: false })];
    for (const decorate of methodOnly) {
      expect(() => {
        Reflect.apply(decorate, undefined, [Effects, { kind: "class" }]);
      }).toThrow(TypeError);
    }
    expect(() => {
      Reflect.apply(replayable, undefined, [() => 1, { kind: "getter" }]);
    }).toThrow(TypeError);
  });
});
