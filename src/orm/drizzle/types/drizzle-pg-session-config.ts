import type { Casing } from "drizzle-orm";
import type { PgDriverClient } from "../../../connectors/pg/index.ts";
import type { SessionOptions } from "../../../core/types/session-options.ts";

export type DrizzlePgSessionConfig<
  TSchema extends Record<string, unknown> = Record<string, never>,
> = {
  readonly client: PgDriverClient;
  readonly schema?: TSchema;
  readonly casing?: Casing;
  readonly sessionOptions?: SessionOptions;
};
