import type { GetColumnData, InferInsertModel, SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

export type PgUpdateValues<TTable extends PgTable> = {
  readonly [K in keyof InferInsertModel<TTable>]?:
    | (K extends keyof TTable["_"]["columns"]
        ? GetColumnData<TTable["_"]["columns"][K]>
        : never)
    | SQL
    | PgColumn
    | undefined;
};
