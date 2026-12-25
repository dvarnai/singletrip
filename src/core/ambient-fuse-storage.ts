import { AsyncLocalStorage } from "node:async_hooks";
import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import type { FuseInterceptor } from "./interfaces/fuse-interceptor.ts";
import type { AmbientFuseSlot } from "./types/ambient-fuse-slot.ts";

const AMBIENT_FUSE_STORAGE = new AsyncLocalStorage<AmbientFuseSlot>();
const BUDGET_SCOPES = new AsyncLocalStorage<readonly symbol[]>();
const NO_SCOPES: readonly symbol[] = [];

export function getBudgetScopes(): readonly symbol[] {
  return BUDGET_SCOPES.getStore() ?? NO_SCOPES;
}

export function runWithBudgetScopes<TResult>(
  scopes: readonly symbol[],
  action: () => TResult,
): TResult {
  return getBudgetScopes() === scopes ? action() : BUDGET_SCOPES.run(scopes, action);
}

export function runWithBudgetScope<TResult>(
  scope: symbol,
  action: () => Promise<TResult>,
): Promise<TResult> {
  return BUDGET_SCOPES.run([scope, ...getBudgetScopes()], async () => await action());
}

export function runWithAmbientFuseSlot<TResult>(
  slot: AmbientFuseSlot,
  action: () => Promise<TResult>,
): Promise<TResult> {
  return AMBIENT_FUSE_STORAGE.run(slot, action);
}

export function getAmbientFuseSlot(): AmbientFuseSlot | undefined {
  // Detached async work can inherit a slot and resume after the plan has ended.
  const slot = AMBIENT_FUSE_STORAGE.getStore();
  return slot?.active ? slot : undefined;
}

export function resolveFuseInterceptor(
  coordinator: object,
  current: FuseInterceptor | undefined,
): FuseInterceptor | undefined {
  const ambient = getAmbientFuseSlot();
  if (!ambient && current) {
    throw new UnfusableBarrierError(
      "SingleTripCoordinator",
      "Another workflow is using this session for fusion. Await its completion before starting unrelated queries.",
    );
  }
  if (!ambient || Object.is(ambient, current)) {
    return current;
  }
  // A second coordinator cannot execute independently, or join another
  // active request, while the caller is still capturing or replaying.
  const bound = current ? undefined : ambient.bindCoordinator(coordinator);
  if (!bound) {
    throw new UnfusableBarrierError(
      "SingleTripCoordinator",
      "A fused stage can use only one coordinator. Pass the same request session to every helper.",
    );
  }
  return bound;
}
