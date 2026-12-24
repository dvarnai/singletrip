export type ConnectorCapabilities = {
  readonly supportsReadFusion: boolean;
  readonly supportsAtomicMutationPlan: boolean;
  readonly supportsReturning: boolean;
  readonly supportsUnifiedFusePlan?: boolean;
  readonly supportsFlowExpressions?: boolean;
};
