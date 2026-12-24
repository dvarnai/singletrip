import type { CanonicalReadAst } from "../types/canonical-read-ast.ts";
import type { CompiledQueryPayload } from "../types/compiled-query-payload.ts";
import type { ConnectorCapabilities } from "../types/connector-capabilities.ts";
import type { ConnectorMutationResponse } from "../types/connector-mutation-response.ts";
import type { ConnectorUnifiedPlanResponse } from "../types/connector-unified-plan-response.ts";
import type { MutationPlanSpec } from "../types/mutation-plan-spec.ts";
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
  ): Promise<readonly (readonly unknown[])[]>;
  executeMutationPlan(plan: MutationPlanSpec): Promise<ConnectorMutationResponse>;
  executeUnifiedPlan?(plan: UnifiedFusePlanSpec): Promise<ConnectorUnifiedPlanResponse>;
}
