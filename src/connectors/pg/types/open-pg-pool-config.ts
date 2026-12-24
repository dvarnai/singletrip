import type { SessionOptions } from "../../../core/types/session-options.ts";

export type OpenPgPoolConfig = {
  readonly connectionString: string;
  readonly sessionOptions?: SessionOptions;
  readonly poolMax?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
};
