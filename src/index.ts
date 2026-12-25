export {
  buildQueryFingerprint,
  computeReadItemDedupKey,
  deduplicatePendingReads,
  hasVolatileSqlFunction,
  normalizeSqlForFingerprint,
} from "./connectors/pg/pg-read-fingerprint.ts";
export { serializeParamValue } from "./core/batch-read-deduplicator.ts";
export { adaptCanonicalAstRows } from "./core/canonical-row-remapper.ts";
export { CoalescingRepository } from "./core/coalescing-repository.ts";
export { GuardRejectedError } from "./core/errors/guard-rejected-error.ts";
export { InteractiveTransactionForbiddenError } from "./core/errors/interactive-transaction-forbidden-error.ts";
export { RoundTripBudgetExceededError } from "./core/errors/round-trip-budget-exceeded-error.ts";
export { UnfusableBarrierError } from "./core/errors/unfusable-barrier-error.ts";
export { UnsupportedCapabilityError } from "./core/errors/unsupported-capability-error.ts";
export { UntransformedFuseError } from "./core/errors/untransformed-fuse-error.ts";
export { fuseGuard } from "./core/fuse-guard-builders.ts";
export {
  assertStandaloneFusePlan,
  discoverFuseCoordinator,
  executeCompiledFusePlan,
  tryDiscoverFuseCoordinator,
} from "./core/fuse-plan-runner.ts";
export { fused } from "./core/fused.ts";
export {
  defaultGuardFailureMapper,
  unwrapGuardedOutcome,
} from "./core/guard-outcomes.ts";
export type { CoalescingSessionLike } from "./core/interfaces/coalescing-session-like.ts";
export type { CompiledFusePlan } from "./core/interfaces/compiled-fuse-plan.ts";
export type { DatabaseConnector } from "./core/interfaces/database-connector.ts";
export type { FuseInterceptor } from "./core/interfaces/fuse-interceptor.ts";
export type { FuseRuntimeHelper } from "./core/interfaces/fuse-runtime-helper.ts";
export type { GuardCapableSession } from "./core/interfaces/guard-capable-session.ts";
export type { MutationStepDescriptor } from "./core/interfaces/mutation-step-descriptor.ts";
export type { SchemaMetadataProvider } from "./core/interfaces/schema-metadata-provider.ts";
export { KeyCoalescer } from "./core/key-coalescer.ts";
export { normalizeQuerySource } from "./core/query-source.ts";
export { barrier, replayable } from "./core/replay-decorators.ts";
export { SingleTripCoordinator } from "./core/single-trip-coordinator.ts";
export { SingleTripSession } from "./core/single-trip-session.ts";
export {
  createCteColumnToken,
  createCteRowRef,
  createCteSymbolicResult,
  extractCteStepId,
  isCteColumnToken,
} from "./core/symbolic-cte-proxy.ts";
export type { AsyncMethod } from "./core/types/async-method.ts";
export type { BatchOptimizerOptions } from "./core/types/batch-optimizer-options.ts";
export type { CanonicalReadAst } from "./core/types/canonical-read-ast.ts";
export type { CoalescedBatchLoader } from "./core/types/coalesced-batch-loader.ts";
export type { CompiledQueryPayload } from "./core/types/compiled-query-payload.ts";
export type { CompositeForeignKeyMetadata } from "./core/types/composite-foreign-key-metadata.ts";
export type { ConnectorCapabilities } from "./core/types/connector-capabilities.ts";
export type { ConnectorMutationResponse } from "./core/types/connector-mutation-response.ts";
export type { ConnectorUnifiedPlanResponse } from "./core/types/connector-unified-plan-response.ts";
export type { CteColumnToken } from "./core/types/cte-column-token.ts";
export type { EagerGuardFollowUpBudget } from "./core/types/eager-guard-follow-up-budget.ts";
export type { FuseComparisonOperator } from "./core/types/fuse-comparison-operator.ts";
export type { FuseGuardAst } from "./core/types/fuse-guard-ast.ts";
export type { FuseGuardEntry } from "./core/types/fuse-guard-entry.ts";
export type { FuseOperand } from "./core/types/fuse-operand.ts";
export type { FuseSequenceItem } from "./core/types/fuse-sequence-item.ts";
export type { FuseStepEntry } from "./core/types/fuse-step-entry.ts";
export type { FusedOptions } from "./core/types/fused-options.ts";
export type { GuardFailureMapper } from "./core/types/guard-failure-mapper.ts";
export type { GuardHttpResolution } from "./core/types/guard-http-resolution.ts";
export type { GuardedReadOutcome } from "./core/types/guarded-read-outcome.ts";
export type { InferDatabaseSession } from "./core/types/infer-database-session.ts";
export type { InferredStepResults } from "./core/types/inferred-step-results.ts";
export type { ManagedSession } from "./core/types/managed-session.ts";
export type { MutationGuardSpec } from "./core/types/mutation-guard-spec.ts";
export type { MutationOutcome } from "./core/types/mutation-outcome.ts";
export type { MutationPlanInput } from "./core/types/mutation-plan-input.ts";
export type { MutationPlanSpec } from "./core/types/mutation-plan-spec.ts";
export type { MutationStepKind } from "./core/types/mutation-step-kind.ts";
export type { MutationStepSpec } from "./core/types/mutation-step-spec.ts";
export type { QuerySource } from "./core/types/query-source.ts";
export type { ReadBatchItem } from "./core/types/read-batch-item.ts";
export type { RoundTripRecord } from "./core/types/round-trip-record.ts";
export type { ExecutionAttempt } from "./core/types/execution-attempt.ts";
export type { ExecutionPlan } from "./core/types/execution-plan.ts";
export type { QuerySession } from "./core/types/query-session.ts";
export type { PlanReporter } from "./core/types/plan-reporter.ts";
export type { SessionMetrics } from "./core/types/session-metrics.ts";
export type { SessionOptions } from "./core/types/session-options.ts";
export type { TableOptimizerMetadata } from "./core/types/table-optimizer-metadata.ts";
export type { UnifiedFusePlanSpec } from "./core/types/unified-fuse-plan-spec.ts";
export type { VerifyContextGuardsOptions } from "./core/types/verify-context-guards-options.ts";
export { generateUuidV7 } from "./core/uuid-v7.ts";
