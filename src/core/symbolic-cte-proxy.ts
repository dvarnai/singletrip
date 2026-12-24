import type { CteColumnToken } from "./types/cte-column-token.ts";

const CTE_STEP_ID_SYMBOL = Symbol.for("singletrip.cte.stepId");

export function isCteColumnToken(value: unknown): value is CteColumnToken {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const tag = (value as { readonly __singletripCteToken?: unknown }).__singletripCteToken;
  return tag === "scalar" || tag === "set";
}

export function extractCteStepId(value: unknown): string | null {
  if (isCteColumnToken(value)) {
    return value.stepId;
  }
  if (typeof value !== "object" && typeof value !== "function") {
    return null;
  }
  if (value === null) {
    return null;
  }
  const stepId = (value as Record<symbol, unknown>)[CTE_STEP_ID_SYMBOL];
  return typeof stepId === "string" ? stepId : null;
}

export function createCteColumnToken(
  stepId: string,
  propertyPath: readonly string[],
  cardinality: "scalar" | "set" = "scalar",
): CteColumnToken {
  const base: CteColumnToken = {
    __singletripCteToken: cardinality,
    stepId,
    propertyPath,
    toJSON: () => ({
      $cteRef: `${stepId}.${propertyPath.join(".")}`,
      cardinality,
    }),
  };

  return new Proxy(base, {
    get(target, prop): unknown {
      if (prop === "then") {
        return undefined;
      }
      if (prop === CTE_STEP_ID_SYMBOL) {
        return stepId;
      }
      if (prop === "__singletripCteToken") {
        return target.__singletripCteToken;
      }
      if (prop === "stepId") {
        return target.stepId;
      }
      if (prop === "propertyPath") {
        return target.propertyPath;
      }
      if (prop === "toJSON") {
        return target.toJSON;
      }
      if (prop === Symbol.toPrimitive) {
        return () => `$cte:${stepId}.${propertyPath.join(".")}`;
      }
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop);
      }
      return createCteColumnToken(stepId, [...propertyPath, prop], cardinality);
    },
  });
}

export function createCteRowRef(stepId: string): unknown {
  const target: Record<string, unknown> = {};
  return new Proxy(target, {
    get(_obj, prop): unknown {
      if (prop === "then") {
        return undefined;
      }
      if (prop === CTE_STEP_ID_SYMBOL) {
        return stepId;
      }
      if (prop === "toJSON") {
        return () => ({ $cteRow: stepId });
      }
      if (prop === Symbol.toPrimitive) {
        return () => `$cteRow:${stepId}`;
      }
      if (typeof prop === "symbol") {
        return undefined;
      }
      return createCteColumnToken(stepId, [prop], "scalar");
    },
  });
}

export function createCteSymbolicResult(stepId: string): unknown {
  const rowRef = createCteRowRef(stepId);
  const backingList = [rowRef];

  return new Proxy(backingList, {
    get(target, prop): unknown {
      if (prop === "then") {
        return undefined;
      }
      if (prop === CTE_STEP_ID_SYMBOL) {
        return stepId;
      }
      if (prop === "map") {
        return (
          mapper: (item: unknown, index: number) => unknown,
        ): readonly unknown[] => {
          const mapped = mapper(rowRef, 0);
          if (isCteColumnToken(mapped)) {
            return [createCteColumnToken(mapped.stepId, mapped.propertyPath, "set")];
          }
          return [mapped];
        };
      }
      if (typeof prop === "symbol" || prop in Array.prototype || /^\d+$/u.test(prop)) {
        return Reflect.get(target, prop);
      }
      if (prop === "length") {
        return 1;
      }
      return createCteColumnToken(stepId, [prop], "scalar");
    },
  });
}
