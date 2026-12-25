import { GuardRejectedError } from "./errors/guard-rejected-error.ts";
import { InteractiveTransactionForbiddenError } from "./errors/interactive-transaction-forbidden-error.ts";
import {
  barrierGuidance,
  budgetExceeded,
  capabilityGuidance,
  captureFailed,
  diagnostic,
  fusionRejected,
  guardRejected,
  interactiveTransaction,
  replayMismatch,
  untransformedFusion,
} from "./errors/query-error-guidance.ts";
import { RoundTripBudgetExceededError } from "./errors/round-trip-budget-exceeded-error.ts";
import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import { UnsupportedCapabilityError } from "./errors/unsupported-capability-error.ts";
import { UntransformedFuseError } from "./errors/untransformed-fuse-error.ts";

const unknownFailure = diagnostic(
  "query_failed",
  "The query or result processing failed.",
  "Inspect the original error in a trusted debugger. Confirm whether any write committed before retrying.",
);

function schedulerGuidance(message: string) {
  if (message.startsWith("Independent writes cannot share a batch with reads")) {
    return diagnostic(
      "mixed_read_write",
      "A read and an independent write were queued together without snapshot permission.",
      "Use session.mutate() for preconditions or RETURNING for written rows. Enable allowPreWriteSnapshotReads only for independent reads of the old state.",
    );
  }
  if (message.startsWith("allowPreWriteSnapshotReads requires")) {
    return diagnostic(
      "mixed_read_write",
      "Snapshot reads require independent write batching.",
      "Set batchIndependentWrites and allowPreWriteSnapshotReads together only when reads may observe the old state.",
    );
  }
  if (message.startsWith("Guarded reads cannot share a snapshot batch")) {
    return diagnostic(
      "mixed_read_write",
      "An explicit guarded read cannot share a snapshot batch with direct writes.",
      "Keep the guarded read separate or move its preconditions into session.mutate({ guards, steps }).",
    );
  }
  if (message.startsWith("Writes cannot run in a guarded read callback")) {
    return diagnostic(
      "guarded_callback_write",
      "A write inside readWithGuards could run before its guard results arrive.",
      "Keep the load callback read-only. Move writes and their guards into session.mutate({ guards, steps }).",
    );
  }
  if (message.startsWith("Context guards changed ")) {
    return diagnostic(
      "guards_changed",
      "A pending context guard changed while the batch was being prepared.",
      "Register checks before starting work. Keep each guard, its query and its parameter values stable until all callers settle.",
    );
  }
  if (message.startsWith("An independent write batch can contain at most")) {
    return diagnostic(
      "batch_too_large",
      "An independent write batch exceeds 100 statements including snapshot reads.",
      "Combine rows into one set-based write or reduce the batch to 100 statements including reads.",
    );
  }
  if (message.startsWith("Unsupported query source:")) {
    return diagnostic(
      "unsupported_query",
      "The query source could not be compiled.",
      "Supply a { sql, params } object or a builder with toSQL() or compile().",
    );
  }
  if (message.startsWith("session.mutate() requires at least one mutation step")) {
    return diagnostic(
      "unsupported_query",
      "The mutation plan contains no write steps.",
      "Supply a named step in session.mutate() or use session.verifyContextGuards() to check guards alone.",
    );
  }
  if (
    message.startsWith("Expected one row array per read") ||
    message.startsWith("Missing row array in read batch response") ||
    message.startsWith("The connector did not return a complete independent write batch")
  ) {
    return diagnostic(
      "query_failed",
      "The connector returned an incomplete batch response.",
      "Check that the connector returns one result per operation in plan order. Verify committed writes before retrying.",
    );
  }
  if (
    message.startsWith("Cannot capture a read without a bound coordinator") ||
    message.startsWith("Could not locate a SingleTripSession")
  ) {
    return captureFailed;
  }
  if (message.startsWith("Fused replay executed more database operations")) {
    return replayMismatch;
  }
  if (message.startsWith("@fused can only decorate")) {
    return fusionRejected;
  }
  return unknownFailure;
}

// Avoid invoking application accessors, inspecting causes or coercing arbitrary
// thrown values. Only use own data properties to choose a fixed diagnostic.
function ownString(error: Error, key: string): string {
  const value: unknown = Object.getOwnPropertyDescriptor(error, key)?.value;
  return typeof value === "string" ? value : "";
}

function classify(error: unknown) {
  if (!(error instanceof Error)) {
    return unknownFailure;
  }
  if (error instanceof GuardRejectedError) {
    return guardRejected;
  }
  if (error instanceof RoundTripBudgetExceededError) {
    return budgetExceeded;
  }
  if (error instanceof InteractiveTransactionForbiddenError) {
    return interactiveTransaction;
  }
  if (error instanceof UntransformedFuseError) {
    return untransformedFusion;
  }
  if (error instanceof UnfusableBarrierError) {
    return barrierGuidance(ownString(error, "reason"));
  }
  if (error instanceof UnsupportedCapabilityError) {
    return capabilityGuidance(ownString(error, "capability"));
  }
  return schedulerGuidance(ownString(error, "message"));
}

/** Never include SQL, parameters, source locations or original error text in plans. */
export function explainQueryError(error: unknown): {
  code: string;
  reason: string;
  hint: string;
} {
  try {
    return { ...classify(error) };
  } catch {
    // A revoked proxy can even throw during instanceof.
    return { ...unknownFailure };
  }
}
