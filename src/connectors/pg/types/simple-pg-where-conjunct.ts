export type SimplePgWhereConjunct = {
  readonly columnName: string;
  readonly operator: "=" | "IN" | "ANY";
  readonly paramIndices: readonly number[];
  readonly rawPredicate: string;
};
