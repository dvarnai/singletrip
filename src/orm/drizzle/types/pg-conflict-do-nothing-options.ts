import type { SQL } from "drizzle-orm";
import type { IndexColumn } from "drizzle-orm/pg-core";

export type PgConflictDoNothingOptions = {
  readonly target?: IndexColumn | IndexColumn[];
  readonly where?: SQL;
};
