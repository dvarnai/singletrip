import { GuardRejectedError } from "./errors/guard-rejected-error.ts";
import type { GuardFailureMapper } from "./types/guard-failure-mapper.ts";
import type { GuardHttpResolution } from "./types/guard-http-resolution.ts";
import type { GuardedReadOutcome } from "./types/guarded-read-outcome.ts";
import type { MutationOutcome } from "./types/mutation-outcome.ts";

export function unwrapGuardedOutcome<TGuardName extends string, TData>(
  outcome: GuardedReadOutcome<TGuardName, TData>,
): TData;
export function unwrapGuardedOutcome<TGuardName extends string, TResults>(
  outcome: MutationOutcome<TGuardName, TResults>,
): TResults;
export function unwrapGuardedOutcome<TGuardName extends string, TData, TResults>(
  outcome: GuardedReadOutcome<TGuardName, TData> | MutationOutcome<TGuardName, TResults>,
): TData | TResults {
  if (!outcome.ok) {
    throw new GuardRejectedError(outcome.failedGuards);
  }
  if ("results" in outcome) {
    return outcome.results;
  }
  return outcome.data;
}

export const defaultGuardFailureMapper: GuardFailureMapper = (
  failedGuards: readonly string[],
): GuardHttpResolution => {
  const isUnauthenticated = failedGuards.some(
    (name) =>
      name === "unauthenticated" ||
      name.startsWith("auth:session") ||
      name.startsWith("auth:token") ||
      name.startsWith("auth:unauthenticated"),
  );
  if (isUnauthenticated) {
    return {
      status: 401,
      code: "unauthorized",
      failedGuards,
    };
  }

  const isForbidden = failedGuards.some(
    (name) =>
      name.startsWith("auth:") ||
      name.startsWith("role:") ||
      name.startsWith("permission:"),
  );
  if (isForbidden) {
    return {
      status: 403,
      code: "forbidden",
      failedGuards,
    };
  }

  return {
    status: 409,
    code: "precondition_failed",
    failedGuards,
  };
};
