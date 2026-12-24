export type PgQueryMetadata = {
  readonly type: "select" | "update" | "delete" | "insert";
  readonly tables: string[];
};
