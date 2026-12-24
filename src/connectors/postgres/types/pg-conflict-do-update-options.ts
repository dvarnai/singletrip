import type { SQL } from "drizzle-orm";
import type { IndexColumn, PgTable } from "drizzle-orm/pg-core";
import type { PgUpdateValues } from "./pg-update-values.ts";

export type PgConflictDoUpdateOptions<TTable extends PgTable> = {
  readonly target: IndexColumn | IndexColumn[];
  readonly targetWhere?: SQL;
  readonly setWhere?: SQL;
  readonly set: PgUpdateValues<TTable>;
};
