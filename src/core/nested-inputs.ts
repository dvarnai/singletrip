import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import { FuseScalar } from "./fuse-scalar.ts";
import { inputData } from "./input-data.ts";
import {
  CTE_COERCION_SENTINEL_PREFIX,
  isCapturedCte,
  isCteColumnToken,
} from "./symbolic-cte-proxy.ts";
import type { CteColumnToken } from "./types/cte-column-token.ts";

function symbolic(value: unknown): boolean {
  if (typeof value === "string") {
    return value.includes(CTE_COERCION_SENTINEL_PREFIX);
  }
  return (
    typeof value === "object" &&
    value !== null &&
    (isCapturedCte(value) || value instanceof FuseScalar || isCteColumnToken(value))
  );
}

function containsSymbolicInput(value: unknown, seen?: Set<object>): boolean {
  if (typeof value !== "object" || value === null) {
    return symbolic(value);
  }
  for (const field of inputData(value, seen)) {
    if (symbolic(field)) {
      return true;
    }
  }
  return false;
}

// A direct field or column projection is substituted in SQL. A row or
// a field inside user data would instead be serialized as a placeholder.
export function validateCteParameter(
  value: unknown,
  location: string,
): CteColumnToken | null {
  if (value instanceof FuseScalar) {
    return null;
  }
  if (isCteColumnToken(value) && value.__singletripCteToken !== "poisoned") {
    return value;
  }
  if (Array.isArray(value) && value.length === 1) {
    const first: unknown = Object.getOwnPropertyDescriptor(value, 0)?.value;
    if (isCteColumnToken(first) && first.__singletripCteToken === "set") {
      return first;
    }
  }
  if (containsSymbolicInput(value)) {
    throw new UnfusableBarrierError(
      location,
      "A query parameter contains a symbolic row, nested field or JavaScript coercion. Bind a field or column projection directly, construct the value in SQL, or hydrate the rows in a separate stage.",
    );
  }
  return null;
}

export function assertBindableParameters(
  params: readonly unknown[],
  location: string,
): void {
  for (const value of params) {
    validateCteParameter(value, location);
  }
}

export function assertNestedInputs(
  args: readonly unknown[],
  indices: readonly number[],
  location: string,
): void {
  const seen = new Set<object>();
  for (const index of indices) {
    if (containsSymbolicInput(args[index], seen)) {
      throw new UnfusableBarrierError(
        location,
        "A nested query computes a parameter from a symbolic input. Forward the field unchanged or compute it in the outer workflow.",
      );
    }
  }
}
