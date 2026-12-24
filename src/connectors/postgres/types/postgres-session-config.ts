import type { Casing } from "drizzle-orm";
import type { SessionOptions } from "../../../core/types/session-options.ts";
import type { PgQueryableClient } from "../interfaces/pg-queryable-client.ts";

export type PostgresSessionConfig<
  TSchema extends Record<string, unknown> = Record<string, never>,
> = {
  readonly client: PgQueryableClient;
  readonly schema?: TSchema;
  readonly casing?: Casing;
  readonly sessionOptions?: SessionOptions;
};
