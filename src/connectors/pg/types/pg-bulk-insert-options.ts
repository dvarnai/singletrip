export type PgBulkInsertOptions = {
  readonly schema?: string;
  readonly table: string;
  /** Distinct column names in the same order as the values in each row. */
  readonly columns: readonly string[];
  /** One to 1,000 positional rows and at most 65,000 bound values. */
  readonly rows: readonly (readonly (string | number | boolean | bigint | null)[])[];
  /** When supplied, a nonempty projection of distinct column names. */
  readonly returning?: readonly string[];
};
