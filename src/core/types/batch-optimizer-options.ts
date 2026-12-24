export type BatchOptimizerOptions = {
  readonly deduplicateExactReads?: boolean;
  readonly reusePkReadsForGuards?: boolean;
  readonly coalescePkPointLookups?: boolean;
  readonly propagateCompositeKeyPredicates?: boolean;
};
