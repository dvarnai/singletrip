import type { Casing } from "drizzle-orm";
import type { SessionOptions } from "../../../core/types/session-options.ts";

export type OpenDrizzlePgPoolConfig<
  TSchema extends Record<string, unknown> = Record<string, never>,
> = {
  readonly connectionString: string;
  readonly schema?: TSchema;
  readonly casing?: Casing;
  readonly sessionOptions?: SessionOptions;
  readonly poolMax?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
};
