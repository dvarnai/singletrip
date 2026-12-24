export type PgRowSource = {
  readonly schema?: string;
  readonly table: string;
  /** Unique, non-null key. Also the final ordering tie-breaker. */
  readonly key: string;
  readonly columns: readonly string[];
  readonly orderBy?: readonly {
    readonly column: string;
    readonly direction?: "asc" | "desc";
  }[];
};
