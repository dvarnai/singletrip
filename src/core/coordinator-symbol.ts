export const SINGLETRIP_COORDINATOR_SYMBOL = Symbol.for("singletrip.coordinator");

export function attachCoordinatorSymbol(target: object, coordinator: unknown): void {
  Object.defineProperty(target, SINGLETRIP_COORDINATOR_SYMBOL, {
    value: coordinator,
    enumerable: false,
    configurable: true,
    writable: false,
  });
}
