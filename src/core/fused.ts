import { UntransformedFuseError } from "./errors/untransformed-fuse-error.ts";
import { discoverFuseCoordinator } from "./fuse-plan-runner.ts";
import { hasReplayContract } from "./replay-decorators.ts";
import type { AsyncMethod } from "./types/async-method.ts";
import type { FusedOptions } from "./types/fused-options.ts";

function wrapRuntimeMethod<TThis, TArgs extends readonly unknown[], TResult>(
  method: AsyncMethod<TThis, TArgs, TResult>,
  methodName: string,
  options?: FusedOptions,
): AsyncMethod<TThis, TArgs, TResult> {
  const fnSource = Function.prototype.toString.call(method);
  if (
    (method as unknown as { __singletripCompiled?: boolean }).__singletripCompiled ||
    fnSource.includes("__singletrip_compiled__") ||
    fnSource.includes("__stExecFuse")
  ) {
    return method;
  }

  const wrapped = async function (this: TThis, ...args: TArgs): Promise<TResult> {
    const mode = options?.untransformed ?? "error";
    if (mode === "error") {
      throw new UntransformedFuseError(methodName);
    }

    const coordinator = discoverFuseCoordinator(this, args);
    const extraTrips = Math.max(1, (options?.maxStages ?? 4) - 1);
    return coordinator.withAdditionalBudget(
      extraTrips,
      `untransformed-staged-fallback:${methodName}`,
      () => method.call(this, ...args),
    );
  };
  return wrapped;
}

function decorateClass<TClass extends abstract new (...args: never[]) => object>(
  target: TClass,
  options?: FusedOptions,
): TClass {
  const proto = target.prototype as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === "constructor") {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
    if (descriptor && typeof descriptor.value === "function") {
      const fn = descriptor.value as AsyncMethod;
      if (hasReplayContract(fn)) {
        continue;
      }
      if (
        fn.constructor.name === "AsyncFunction" ||
        (fn as unknown as { __singletripCompiled?: boolean }).__singletripCompiled
      ) {
        Object.defineProperty(proto, key, {
          ...descriptor,
          value: wrapRuntimeMethod(fn, `${target.name}.${key}`, options),
        });
      }
    }
  }
  return target;
}

export function fused<TThis, TArgs extends readonly unknown[], TResult>(
  target: AsyncMethod<TThis, TArgs, TResult>,
  context: ClassMethodDecoratorContext<TThis, AsyncMethod<TThis, TArgs, TResult>>,
): AsyncMethod<TThis, TArgs, TResult>;
export function fused<TClass extends abstract new (...args: never[]) => object>(
  target: TClass,
  context: ClassDecoratorContext<TClass>,
): TClass;
export function fused(options?: FusedOptions): {
  <TThis, TArgs extends readonly unknown[], TResult>(
    target: AsyncMethod<TThis, TArgs, TResult>,
    context: ClassMethodDecoratorContext<TThis, AsyncMethod<TThis, TArgs, TResult>>,
  ): AsyncMethod<TThis, TArgs, TResult>;
  <TClass extends abstract new (...args: never[]) => object>(
    target: TClass,
    context: ClassDecoratorContext<TClass>,
  ): TClass;
};
export function fused(
  targetOrOptions?: unknown,
  maybeContext?: DecoratorContext,
): unknown {
  if (maybeContext) {
    if (maybeContext.kind === "method") {
      return wrapRuntimeMethod(targetOrOptions as AsyncMethod, String(maybeContext.name));
    }
    if (maybeContext.kind === "class") {
      return decorateClass(targetOrOptions as abstract new (...args: never[]) => object);
    }
    throw new Error(
      `@fused can only decorate classes or async methods (got ${maybeContext.kind}).`,
    );
  }

  const options = targetOrOptions as FusedOptions | undefined;
  return (target: unknown, context: DecoratorContext): unknown => {
    if (context.kind === "method") {
      return wrapRuntimeMethod(target as AsyncMethod, String(context.name), options);
    }
    if (context.kind === "class") {
      return decorateClass(target as abstract new (...args: never[]) => object, options);
    }
    throw new Error(
      `@fused can only decorate classes or async methods (got ${context.kind}).`,
    );
  };
}
