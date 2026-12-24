export type PgQueryResult<TRow = Record<string, unknown>> = {
  readonly rows: TRow[];
  readonly rowCount: number;
  readonly command:
    "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "CALL" | "COMMIT" | "ROLLBACK";
  readonly oid: number;
  readonly fields: readonly never[];
};
