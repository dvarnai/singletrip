/** Connectors report actual rewrites using zero-based input indexes. */
export type PlanReporter = (
  optimization: "primary-key-coalescing" | "guard-read-reuse" | "predicate-pushdown",
  indexes: readonly number[],
) => void;
