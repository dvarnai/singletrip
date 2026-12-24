import type { ConnectorCapabilities } from "../types/connector-capabilities.ts";
import type { ConnectorMutationResponse } from "../types/connector-mutation-response.ts";
import type { ConnectorUnifiedPlanResponse } from "../types/connector-unified-plan-response.ts";
import type { MutationPlanSpec } from "../types/mutation-plan-spec.ts";
import type { ReadBatchItem } from "../types/read-batch-item.ts";
import type { UnifiedFusePlanSpec } from "../types/unified-fuse-plan-spec.ts";

export interface DatabaseConnector {
  readonly dialectName: string;
  readonly capabilities: ConnectorCapabilities;
  executeReadBatch(items: readonly ReadBatchItem[]): Promise<readonly unknown[]>;
  executeMutationPlan(plan: MutationPlanSpec): Promise<ConnectorMutationResponse>;
  executeUnifiedPlan?(plan: UnifiedFusePlanSpec): Promise<ConnectorUnifiedPlanResponse>;
}
