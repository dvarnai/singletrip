import type { PgQueryConfig } from "../types/pg-query-config.ts";
import type { PgPoolQueryResult } from "../types/pg-pool-query-result.ts";
import type { PgPoolClientLike } from "./pg-pool-client-like.ts";

export interface PgPoolLike {
  readonly options: Readonly<Record<string, unknown>>;
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
  connect(): Promise<PgPoolClientLike>;
  query<TRow = Record<string, unknown>>(
    queryTextOrConfig: string | PgQueryConfig,
    values?: readonly unknown[],
  ): Promise<PgPoolQueryResult<TRow>>;
  end(): Promise<void>;
  on(event: string, listener: (...args: never[]) => void): this;
}
