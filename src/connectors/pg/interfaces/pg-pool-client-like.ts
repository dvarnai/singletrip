import type { PgQueryConfig } from "../types/pg-query-config.ts";
import type { PgQueryResult } from "../types/pg-query-result.ts";
import type { PgCursorLike } from "./pg-cursor-like.ts";

export interface PgPoolClientLike {
  query<TRow = Record<string, unknown>>(
    queryTextOrConfig: string | PgQueryConfig,
    values?: readonly unknown[],
  ): Promise<PgQueryResult<TRow>>;
  query<TRow>(cursor: PgCursorLike<TRow>): PgCursorLike<TRow>;
  release(err?: Error | boolean): void;
}
