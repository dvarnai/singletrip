import { runWithAmbientFuseSlot } from "./ambient-fuse-storage.ts";
import { SINGLETRIP_COORDINATOR_SYMBOL } from "./coordinator-symbol.ts";
import type { SingleTripCoordinator } from "./single-trip-coordinator.ts";

export { runWithAmbientFuseSlot };

function isCoordinatorInstance(value: unknown): value is SingleTripCoordinator {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as {
    readonly executeUnifiedFusePlan?: unknown;
    readonly setFuseInterceptor?: unknown;
  };
  return (
    typeof candidate.executeUnifiedFusePlan === "function" &&
    typeof candidate.setFuseInterceptor === "function"
  );
}

function extractDirectCoordinator(candidate: unknown): SingleTripCoordinator | null {
  if (isCoordinatorInstance(candidate)) {
    return candidate;
  }
  if (typeof candidate !== "object" && typeof candidate !== "function") {
    return null;
  }
  if (candidate === null) {
    return null;
  }
  const bySymbol = (candidate as Record<symbol, unknown>)[SINGLETRIP_COORDINATOR_SYMBOL];
  if (isCoordinatorInstance(bySymbol)) {
    return bySymbol;
  }
  const maybeSession = candidate as { readonly coordinator?: unknown };
  if (isCoordinatorInstance(maybeSession.coordinator)) {
    return maybeSession.coordinator;
  }
  return null;
}

function readSafeOwnValues(target: object): readonly unknown[] {
  const values: unknown[] = [];
  for (const key of Object.getOwnPropertyNames(target)) {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc && "value" in desc && desc.value !== undefined) {
      values.push(desc.value);
    }
  }
  for (const sym of Object.getOwnPropertySymbols(target)) {
    if (sym === SINGLETRIP_COORDINATOR_SYMBOL) {
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(target, sym);
    if (desc && "value" in desc && desc.value !== undefined) {
      values.push(desc.value);
    }
  }
  return values;
}

function searchObjectGraph(
  root: unknown,
  maxDepth: number,
  visited: Set<object>,
): SingleTripCoordinator | null {
  const direct = extractDirectCoordinator(root);
  if (direct) {
    return direct;
  }
  if (maxDepth <= 0 || typeof root !== "object" || root === null) {
    return null;
  }
  if (Array.isArray(root) || visited.has(root)) {
    return null;
  }
  visited.add(root);

  const ownValues = readSafeOwnValues(root);
  for (const val of ownValues) {
    const immediate = extractDirectCoordinator(val);
    if (immediate) {
      return immediate;
    }
  }

  if (maxDepth > 1) {
    for (const val of ownValues) {
      const nested = searchObjectGraph(val, maxDepth - 1, visited);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

export function tryDiscoverFuseCoordinator(
  thisArg: unknown,
  args: readonly unknown[],
): SingleTripCoordinator | null {
  const visited = new Set<object>();
  for (const arg of args) {
    const foundArg = searchObjectGraph(arg, 1, visited);
    if (foundArg) {
      return foundArg;
    }
  }
  const foundThis = searchObjectGraph(thisArg, 3, visited);
  if (foundThis) {
    return foundThis;
  }
  if (typeof thisArg === "object" && thisArg !== null && "session" in thisArg) {
    try {
      const viaGetter = extractDirectCoordinator(
        (thisArg as { readonly session?: unknown }).session,
      );
      if (viaGetter) {
        return viaGetter;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function discoverFuseCoordinator(
  thisArg: unknown,
  args: readonly unknown[],
): SingleTripCoordinator {
  const found = tryDiscoverFuseCoordinator(thisArg, args);
  if (found) {
    return found;
  }
  throw new Error(
    "Could not locate a SingleTripSession on @fused / 'use singletrip' target. " +
      "Inject session, db, or a repository onto 'this', pass session as an argument, or call session queries inside the body.",
  );
}
