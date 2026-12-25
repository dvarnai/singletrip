import type { CanonicalReadAst } from "../types/canonical-read-ast.ts";
import type { CompiledQueryPayload } from "../types/compiled-query-payload.ts";
import type { ConnectorCapabilities } from "../types/connector-capabilities.ts";
import type { ConnectorMutationResponse } from "../types/connector-mutation-response.ts";
import type { ConnectorUnifiedPlanResponse } from "../types/connector-unified-plan-response.ts";
import type { MutationGuardSpec } from "../types/mutation-guard-spec.ts";
import type { MutationPlanSpec } from "../types/mutation-plan-spec.ts";
import type { MutationStepSpec } from "../types/mutation-step-spec.ts";
import type { PlanReporter } from "../types/plan-reporter.ts";
import type { ReadBatchItem } from "../types/read-batch-item.ts";
import type { UnifiedFusePlanSpec } from "../types/unified-fuse-plan-spec.ts";

export interface DatabaseConnector {
  readonly dialectName: string;
  readonly capabilities: ConnectorCapabilities;
  /** Return stable SQL for safe textual deduplication, or null to keep reads separate. */
  fingerprintReadSql?(sqlText: string): string | null;
  /** Optional semantic match. Returning an AST certifies that sharing is safe. */
  canonicalizeRead?(payload: CompiledQueryPayload): CanonicalReadAst | null;
  /** Return one row array per item, in order. Report optimization savings separately. */
  executeReadBatch(
    items: readonly ReadBatchItem<readonly unknown[]>[],
    reportSavings?: (savedPhysicalQueries: number) => void,
    reportPlan?: PlanReporter,
  ): Promise<readonly (readonly unknown[])[]>;
  /** Validate all submitted reads, including any deduplicated originals, before
   * charging a trip. Dispatch must gate every result in SQL and reject with
   * GuardRejectedError before decoding any rows when a check fails. */
  prepareGuardedReads?(
    guards: readonly MutationGuardSpec[],
    items: readonly ReadBatchItem<readonly unknown[]>[],
    originals?: readonly ReadBatchItem[],
    reportPlan?: PlanReporter,
  ): (
    reportSavings?: (savedPhysicalQueries: number) => void,
  ) => Promise<readonly (readonly unknown[])[]>;
  /** Reject unsupported shapes and possible write conflicts before charging a trip. */
  assertIndependentWrites?(steps: readonly MutationStepSpec[]): void;
  /** Validate plain reads sharing the original table snapshot with these writes. */
  assertSnapshotReads?(
    reads: readonly ReadBatchItem[],
    steps: readonly MutationStepSpec[],
  ): void;
  /** Validate direct writes and snapshot reads, then return a dispatch that
   * enforces the pending guards on every operation in one atomic statement. */
  prepareGuardedWrites?(plan: MutationPlanSpec): () => Promise<ConnectorMutationResponse>;
  executeMutationPlan(plan: MutationPlanSpec): Promise<ConnectorMutationResponse>;
  executeUnifiedPlan?(
    plan: UnifiedFusePlanSpec,
    reportPlan?: PlanReporter,
  ): Promise<ConnectorUnifiedPlanResponse>;
}
