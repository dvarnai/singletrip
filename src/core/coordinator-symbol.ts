export const SINGLETRIP_COORDINATOR_SYMBOL = Symbol.for("singletrip.coordinator");

// Only the runner may dispatch a compiled plan while its interceptor is active.
export const FUSE_DISPATCH = Symbol("singletrip.fuse-dispatch");

export function attachCoordinatorSymbol(target: object, coordinator: unknown): void {
  Object.defineProperty(target, SINGLETRIP_COORDINATOR_SYMBOL, {
    value: coordinator,
    enumerable: false,
    configurable: true,
    writable: false,
  });
}
