import type { PgRowSource } from "./pg-row-source.ts";

export type PgAncestorsOptions = Omit<PgRowSource, "orderBy"> & {
  readonly parentKey: string;
  readonly start: unknown;
  /** Maximum number of parent edges to follow, between 0 and 1000. */
  readonly maxDepth: number;
  /** Includes the starting node at depth zero. Must be between 1 and 1001. */
  readonly maxRows: number;
};
