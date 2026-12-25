// Only literal text belongs in these diagnostics. A capability, source location
// or message can contain application data even when the error type is known.
export function diagnostic(code: string, reason: string, hint: string) {
  return { code, reason, hint };
}

export const guardRejected = diagnostic(
  "guard_rejected",
  "A required database guard denied the operation.",
  "Check the caller's session, permissions and business preconditions before retrying. Keep the guard in place.",
);

export const budgetExceeded = diagnostic(
  "budget_exceeded",
  "No round trip remains in this scope. Sequential queries never receive an automatic extra trip.",
  "Start independent reads together with Promise.all before awaiting any one of them. For a required later trip, start and await it inside session.withAdditionalBudget(1, reason, action).",
);

export const interactiveTransaction = diagnostic(
  "interactive_transaction",
  "An interactive transaction would require separate database round trips.",
  "Put the preconditions and atomic write steps in session.mutate({ guards, steps }).",
);

export const untransformedFusion = diagnostic(
  "untransformed_fusion",
  "A fused target ran without its compile-time transformation.",
  "Apply the singletrip/compiler plugin to this source file or start Node with --import singletrip/register.",
);

export const captureFailed = diagnostic(
  "capture_failed",
  "The fused workflow could not capture a single plan on one session.",
  "Pass the same request session to every helper. Finish any active workflow on it before starting another.",
);

export const replayMismatch = diagnostic(
  "replay_mismatch",
  "Replay did not follow the captured database operations.",
  "Keep query order and inputs stable across capture and replay. Move side effects into an outer @barrier step.",
);

export const fusionRejected = diagnostic(
  "fusion_rejected",
  "The compiler could not prove this workflow safe to fuse.",
  "Check the reported source location and helper declarations. Move external effects to an outer @barrier step or split the workflow into explicit stages.",
);

export function barrierGuidance(reason: string) {
  if (reason.startsWith("Mutation may run twice")) {
    return diagnostic(
      "fusion_rejected",
      "An assignment could change external state during both capture and replay.",
      "Assign only to stage-local variables. Move external changes outside fusion or into a separate @barrier step.",
    );
  }
  if (reason.startsWith('Call to "') && reason.includes("may run twice")) {
    return diagnostic(
      "fusion_rejected",
      "A helper could run twice and its effects could not be verified.",
      "Use a typed session for queries, declare @replayable only for a verified repeatable helper and move external effects to an outer @barrier step.",
    );
  }
  if (reason.startsWith("A fused input batch requires a plain array")) {
    return diagnostic(
      "batch_too_large",
      "Fused input batches require a plain array of at most 100 values.",
      "Use a bounded array of scalar inputs or express the operation as one set-based query.",
    );
  }
  if (reason.startsWith("A fused input batch requires dense scalar values")) {
    return diagnostic(
      "invalid_parameters",
      "The fused input array contains a gap, accessor or unsupported value.",
      "Pass a plain array of strings, booleans, finite numbers or bigints.",
    );
  }
  if (reason.startsWith("Database and replay disagree")) {
    return replayMismatch;
  }
  if (reason.startsWith("A helper captured a read after mutation")) {
    return diagnostic(
      "capture_failed",
      "A captured read needs the result of an earlier write.",
      "Use RETURNING for the written rows or move the dependent read into a later stage.",
    );
  }
  if (reason.startsWith("A helper captured a mutation")) {
    return diagnostic(
      "capture_failed",
      "A read-only stage captured a write.",
      "Use a direct session mutation or declare a verified replay-safe write helper with @replayable({ writes: true }).",
    );
  }
  if (
    reason.startsWith("A JavaScript guard can only run during replay") ||
    reason.startsWith("Declare mutation guards before the first write")
  ) {
    return diagnostic(
      "capture_failed",
      "A precondition could not gate the captured write.",
      "Declare guards before the first write. Evaluate JavaScript preconditions in a separate stage before the mutation.",
    );
  }
  if (
    reason.startsWith("A plan with a barrier") ||
    reason.startsWith("A helper cannot dispatch a separate plan")
  ) {
    return diagnostic(
      "capture_failed",
      "A nested helper tried to run its own plan during fusion.",
      "Move plan dispatch and stage boundaries to the outermost workflow.",
    );
  }
  if (
    reason.startsWith("Another workflow is using this session") ||
    reason.startsWith("A fused stage can use only one coordinator") ||
    reason.startsWith("This query requires a client bound")
  ) {
    return captureFailed;
  }
  return fusionRejected;
}

function automaticGuidance(capability: string) {
  if (capability.endsWith("only plain inserts may share a target table")) {
    return diagnostic(
      "overlapping_writes",
      "Independent writes may target the same table only for plain inserts.",
      "Combine changes into one set-based write or express dependencies in session.mutate().",
    );
  }
  if (capability.endsWith("at most 65535 parameters across all statements")) {
    return diagnostic(
      "batch_too_large",
      "The batch exceeds the combined limit of 65,535 parameters.",
      "Count guard parameters too. Reduce the group size or bind a collection where supported.",
    );
  }
  if (
    capability.includes("placeholder") ||
    capability.endsWith("dense list of parameters")
  ) {
    return diagnostic(
      "invalid_parameters",
      "The query placeholders and parameter list do not match.",
      "Use consecutive placeholder numbers starting at one and bind a value at every position.",
    );
  }
  if (capability.endsWith("100 guards") || capability.endsWith("1662 guarded reads")) {
    return diagnostic(
      "batch_too_large",
      "The guarded group is outside the supported size limits.",
      "Use 1–100 guards and at most 1,662 guarded reads. Consolidate checks or reads without dropping preconditions.",
    );
  }
  if (capability.endsWith("comments are unsupported")) {
    return diagnostic(
      "unsupported_query",
      "The automatic batch cannot validate a statement containing SQL comments.",
      "Remove comments from each statement, including the guard queries, and bind values separately.",
    );
  }
  if (
    capability.startsWith("automatic context guards — ") ||
    capability.endsWith("unsupported SELECT token")
  ) {
    return unsupportedGuardQuery;
  }
  return unsupportedQuery;
}

const unsupportedGuardQuery = diagnostic(
  "unsupported_guard_query",
  "A guard or guarded read cannot be checked safely in the combined statement.",
  "Use one non-locking SELECT per guard or read. Avoid comments, WITH, reserved _st_ names and functions that change session state.",
);

const unsupportedQuery = diagnostic(
  "unsupported_query",
  "This statement cannot be combined safely in the requested plan.",
  "Use one simple SELECT or one targeted write per operation. Name INSERT columns, use VALUES and include a WHERE predicate on UPDATE or DELETE.",
);

export function capabilityGuidance(capability: string) {
  if (capability.startsWith("automatic context guards")) {
    return automaticGuidance(capability);
  }
  if (
    capability.includes("mixing DEFAULT") ||
    capability.startsWith("typed expressions in guarded multi-row INSERT")
  ) {
    return diagnostic(
      "unsupported_query",
      "A guarded multi-row insert cannot preserve these value types or defaults.",
      "Use bare parameters, string literals or NULL. Use DEFAULT consistently for every row of a defaulted column.",
    );
  }
  if (capability.startsWith("automatic guarded INSERT requires INSERT privileges")) {
    return diagnostic(
      "unsupported_query",
      "The database role cannot insert into a named defaulted column.",
      "Check the role's column permissions and omit unused defaulted columns from the insert list.",
    );
  }
  if (
    capability.startsWith("utility commands or SELECT INTO") ||
    capability.startsWith("guards or untyped queries as snapshot reads")
  ) {
    return unsupportedGuardQuery;
  }
  if (
    capability.startsWith("multiple statements") ||
    capability.startsWith("guarded INSERT") ||
    capability.startsWith("automatic guard injection") ||
    capability.startsWith("guarded or combined top-level writes") ||
    capability.startsWith("WITH writes, MERGE and CALL") ||
    capability.startsWith("top-level or mixed independent writes") ||
    capability.startsWith("CALL requires a direct session client")
  ) {
    return unsupportedQuery;
  }
  return diagnostic(
    "unsupported_connector",
    "The selected connector does not support a required feature.",
    "Check the connector's capabilities and version. Use a compatible connector or an explicit plan that preserves all guards.",
  );
}
