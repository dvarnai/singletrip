import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";

export const MAX_INPUT_BATCH_SIZE = 100;

/** Snapshot without invoking user-defined array methods, iterators or index getters. */
export function copyBatchInputs<T>(input: readonly T[], location: string): readonly T[] {
  if (
    !Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Array.prototype ||
    Object.hasOwn(input, "map") ||
    Object.hasOwn(input, Symbol.iterator) ||
    input.length > MAX_INPUT_BATCH_SIZE
  ) {
    throw new UnfusableBarrierError(
      location,
      `A fused input batch requires a plain array of at most ${String(MAX_INPUT_BATCH_SIZE)} values.`,
    );
  }
  const snapshot: T[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(input, index);
    const value: unknown = descriptor?.value;
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      typeof value !== "bigint" &&
      !(typeof value === "number" && Number.isFinite(value))
    ) {
      throw new UnfusableBarrierError(
        location,
        "A fused input batch requires dense scalar values without accessors.",
      );
    }
    snapshot.push(value as T);
  }
  return snapshot;
}
