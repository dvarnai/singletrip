import { AsyncLocalStorage } from "node:async_hooks";
import type { AmbientFuseSlot } from "./types/ambient-fuse-slot.ts";

const AMBIENT_FUSE_STORAGE = new AsyncLocalStorage<AmbientFuseSlot>();

export function runWithAmbientFuseSlot<TResult>(
  slot: AmbientFuseSlot,
  action: () => Promise<TResult>,
): Promise<TResult> {
  return AMBIENT_FUSE_STORAGE.run(slot, action);
}

export function getAmbientFuseSlot(): AmbientFuseSlot | undefined {
  return AMBIENT_FUSE_STORAGE.getStore();
}
