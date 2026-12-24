import type { CompositeForeignKeyMetadata } from "./composite-foreign-key-metadata.ts";

export type TableOptimizerMetadata = {
  readonly tableName: string;
  readonly primaryKey: readonly string[];
  readonly columns?: readonly string[];
  readonly uniqueColumns?: readonly (readonly string[])[];
  readonly compositeForeignKeys?: readonly CompositeForeignKeyMetadata[];
};
