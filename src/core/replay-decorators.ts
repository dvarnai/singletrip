import { assertStandaloneFusePlan } from "./fuse-plan-runner.ts";
import type { ReplayMethodContext } from "./types/replay-method-context.ts";

// Method decorators run before the class decorator. Keep even async helpers
// out of class-wide @fused wrapping without mutating their function objects.
const explicitContracts = new WeakSet<object>();

export function hasReplayContract(target: object): boolean {
  return explicitContracts.has(target);
}

function checkMethod(
  target: unknown,
  context: Pick<DecoratorContext, "kind">,
): asserts target is (...args: unknown[]) => unknown {
  if (context.kind !== "method" || typeof target !== "function") {
    throw new TypeError("This decorator requires a method.");
  }
  if (hasReplayContract(target)) {
    throw new TypeError("A method can have only one @replayable or @barrier annotation.");
  }
}

function markMethod<T extends object>(target: T, context: ReplayMethodContext): T {
  checkMethod(target, context);
  explicitContracts.add(target);
  return target;
}

function markReplayable<T extends object>(
  target: T,
  context: ReplayMethodContext | Pick<ClassDecoratorContext, "kind">,
): T {
  if (context.kind === "class") {
    if (typeof target !== "function") {
      throw new TypeError("@replayable requires a class or method.");
    }
    if (hasReplayContract(target)) {
      throw new TypeError("A class can have only one @replayable annotation.");
    }
    explicitContracts.add(target);
    return target;
  }
  return markMethod(target, context);
}

/** Declare a class or method safe to run during both capture and replay. */
export function replayable<T extends object>(
  target: T,
  context: ReplayMethodContext | Pick<ClassDecoratorContext, "kind">,
): T;
export function replayable(): typeof markReplayable;
export function replayable(options: { readonly writes: boolean }): typeof markMethod;
export function replayable(
  value?: unknown,
  context?: ReplayMethodContext | Pick<ClassDecoratorContext, "kind">,
): unknown {
  if (context) {
    return markReplayable(value as object, context);
  }
  if (arguments.length === 0) {
    return markReplayable;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("writes" in value) ||
    typeof value.writes !== "boolean" ||
    Object.keys(value).some((key) => key !== "writes")
  ) {
    throw new TypeError("@replayable expects a boolean writes option.");
  }
  // The compiler consumes the write policy. Runtime invocation stays unchanged.
  return markMethod;
}

function guardMethod<T extends object>(target: T, context: ReplayMethodContext): T {
  checkMethod(target, context);
  const plan = {
    marker: "__singletrip_compiled__",
    sourceLocation: `@barrier ${String(context.name)}`,
  } as const;
  const guarded = new Proxy(target, {
    apply(method, receiver: unknown, args: unknown[]): unknown {
      assertStandaloneFusePlan(receiver, args, plan);
      return Reflect.apply(method, receiver, args);
    },
  });
  explicitContracts.add(guarded);
  return guarded;
}

/** Run a side effect only outside an active capture or replay. */
export function barrier<T extends object>(target: T, context: ReplayMethodContext): T;
export function barrier(): typeof guardMethod;
export function barrier(value?: unknown, context?: ReplayMethodContext): unknown {
  if (arguments.length === 0) {
    return guardMethod;
  }
  if (!context) {
    throw new TypeError("@barrier does not accept options.");
  }
  return guardMethod(value as object, context);
}
