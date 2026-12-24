export type PgProcedureOptions = {
  readonly schema: string;
  readonly name: string;
  /** Positional IN and INOUT arguments. Supply null for an OUT placeholder. */
  readonly values?: readonly unknown[];
};
