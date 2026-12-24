import { AsyncLocalStorage } from "node:async_hooks";
import type { AmbientFuseSlot } from "./types/ambient-fuse-slot.ts";

const AMBIENT_FUSE_STORAGE = new AsyncLocalStorage<AmbientFuseSlot>();
const BUDGET_SCOPES = new AsyncLocalStorage<readonly symbol[]>();

export function getBudgetScopes(): readonly symbol[] {
  return BUDGET_SCOPES.getStore() ?? [];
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
