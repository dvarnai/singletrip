import type { SimplePgSelectColumn } from "./simple-pg-select-column.ts";
import type { SimplePgWhereConjunct } from "./simple-pg-where-conjunct.ts";

export type SimplePgSelectAst = {
  readonly tableName: string;
  readonly tableAlias: string;
  readonly selectAll: boolean;
  readonly columns: readonly SimplePgSelectColumn[];
  readonly conjuncts: readonly SimplePgWhereConjunct[];
  readonly hasLimitOne: boolean;
};
