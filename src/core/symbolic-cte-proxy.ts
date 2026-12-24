import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import type { CteColumnToken } from "./types/cte-column-token.ts";

const CTE_STEP_ID_SYMBOL = Symbol.for("singletrip.cte.stepId");
export const CTE_COERCION_SENTINEL_PREFIX = "\u0000__singletrip_cte_taint__:";

export function isCteColumnToken(value: unknown): value is CteColumnToken {
  if (typeof value !== "object" && typeof value !== "function") {
    return false;
  }
  if (value === null) {
    return false;
  }
  const tag = (value as { readonly __singletripCteToken?: unknown }).__singletripCteToken;
  return tag === "scalar" || tag === "set" || tag === "poisoned";
}

export function isPoisonedCteValue(value: unknown): string | null {
  if (typeof value === "string" && value.includes(CTE_COERCION_SENTINEL_PREFIX)) {
    const idx = value.indexOf(CTE_COERCION_SENTINEL_PREFIX);
    return value.slice(idx + CTE_COERCION_SENTINEL_PREFIX.length);
  }
  if (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    (value as { readonly __singletripCteToken?: unknown }).__singletripCteToken ===
      "poisoned"
  ) {
    const token = value as CteColumnToken;
    return `${token.stepId}.${token.propertyPath.join(".")}`;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = isPoisonedCteValue(item);
      if (nested !== null) {
        return nested;
      }
    }
  } else if (typeof value === "object" && value !== null && !isCteColumnToken(value)) {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      for (const val of Object.values(value as Record<string, unknown>)) {
        const nested = isPoisonedCteValue(val);
        if (nested !== null) {
          return nested;
        }
      }
    }
  }
  return null;
}

export function unwrapWrappedFuseError(error: unknown): never {
  if (error instanceof Error && error.cause instanceof UnfusableBarrierError) {
    throw error.cause;
  }
  throw error;
}

export function assertNoPoisonedCteParameters(
  params: readonly unknown[],
  locationHint: string,
): void {
  const poisonedSource = isPoisonedCteValue(params);
  if (poisonedSource !== null) {
    throw new UnfusableBarrierError(
      locationHint,
      `Downstream SQL parameter depends on a JavaScript transformation or coercion of symbolic CTE reference "${poisonedSource}". Move the transformation into SQL or opt into @fused({ maxStages: 2 }).`,
    );
  }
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

const KNOWN_JS_VALUE_METHODS = new Set([
  "toLowerCase",
  "toUpperCase",
  "toLocaleLowerCase",
  "toLocaleUpperCase",
  "trim",
  "trimStart",
  "trimEnd",
  "substring",
  "slice",
  "split",
  "replace",
  "replaceAll",
  "padStart",
  "padEnd",
  "startsWith",
  "endsWith",
  "charAt",
  "charCodeAt",
  "normalize",
  "repeat",
  "toFixed",
  "toExponential",
  "toPrecision",
]);

export function createCteColumnToken(
  stepId: string,
  propertyPath: readonly string[],
  cardinality: "scalar" | "set" | "poisoned" = "scalar",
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
      if (
        prop === "then" ||
        prop === "getSQL" ||
        prop === "toOperationNode" ||
        prop === "toPostgres"
      ) {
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
        return () => `${CTE_COERCION_SENTINEL_PREFIX}${stepId}.${propertyPath.join(".")}`;
      }
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop);
      }
      if (KNOWN_JS_VALUE_METHODS.has(prop)) {
        return () =>
          createCteColumnToken(stepId, [...propertyPath, `${prop}()`], "poisoned");
      }
      const nextCard = cardinality === "poisoned" ? "poisoned" : cardinality;
      return createCteColumnToken(stepId, [...propertyPath, prop], nextCard);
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
        return () => `${CTE_COERCION_SENTINEL_PREFIX}${stepId}`;
      }
      if (typeof prop === "symbol") {
        return undefined;
      }
      return createCteColumnToken(stepId, [prop], "scalar");
    },
  });
}

const POISONED_ARRAY_METHODS = new Set([
  "filter",
  "find",
  "findIndex",
  "some",
  "every",
  "reduce",
  "reduceRight",
  "flatMap",
  "slice",
  "sort",
  "toSorted",
  "reverse",
  "toReversed",
  "join",
]);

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
            const nextCard =
              mapped.__singletripCteToken === "poisoned" ? "poisoned" : "set";
            const projection = [
              createCteColumnToken(mapped.stepId, mapped.propertyPath, nextCard),
            ];
            // A direct column map has exactly one value per source row. Retain
            // that provenance so an empty-list guard becomes SQL EXISTS rather
            // than testing the truthiness of the capture placeholder.
            if (
              nextCard === "set" &&
              mapped.stepId === stepId &&
              mapped.propertyPath.length === 1
            ) {
              Object.defineProperty(projection, CTE_STEP_ID_SYMBOL, { value: stepId });
            }
            return projection;
          }
          const tainted = isPoisonedCteValue(mapped);
          if (tainted !== null) {
            return [createCteColumnToken(stepId, [tainted], "poisoned")];
          }
          return [mapped];
        };
      }
      if (typeof prop === "string" && POISONED_ARRAY_METHODS.has(prop)) {
        return () => createCteColumnToken(stepId, [`${prop}()`], "poisoned");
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
