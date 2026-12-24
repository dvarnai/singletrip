import type { PgQueryConfig } from "../types/pg-query-config.ts";
import type { PgPoolQueryResult } from "../types/pg-pool-query-result.ts";
import type { PgCursorLike } from "./pg-cursor-like.ts";

export interface PgPoolClientLike {
  query<TRow = Record<string, unknown>>(
    queryTextOrConfig: string | PgQueryConfig,
    values?: readonly unknown[],
  ): Promise<PgPoolQueryResult<TRow>>;
  query<TRow>(cursor: PgCursorLike<TRow>): PgCursorLike<TRow>;
  release(err?: Error | boolean): void;
}
