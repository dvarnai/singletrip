export type CanonicalReadAst = {
  readonly semanticKey: string;
  readonly selectAll: boolean;
  readonly columns: readonly {
    readonly columnName: string;
    readonly outputAlias: string;
  }[];
};
