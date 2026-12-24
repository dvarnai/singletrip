export type GuardReusePlan = {
  readonly sharedReadIndices: ReadonlyMap<number, string>;
  readonly guardRewrites: ReadonlyMap<
    number,
    {
      readonly cteName: string;
      readonly residualPredicates: readonly {
        readonly outputAlias: string;
        readonly paramValue: unknown;
      }[];
    }
  >;
};
