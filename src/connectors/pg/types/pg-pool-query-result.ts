import type { PgQueryResult } from "./pg-query-result.ts";

/** Pool consumers use a fixed command union. CALL is a direct client operation. */
export type PgPoolQueryResult<TRow> = PgQueryResult<TRow> & {
  readonly command: Exclude<PgQueryResult["command"], "CALL">;
};
