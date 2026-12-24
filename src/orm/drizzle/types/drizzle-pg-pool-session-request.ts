import type { Casing } from "drizzle-orm";
import type { SessionOptions } from "../../../core/types/session-options.ts";
import type { DrizzlePgSession } from "./drizzle-pg-session.ts";

export type DrizzlePgPoolSessionRequest<
  TSchema extends Record<string, unknown>,
  TResult,
> = {
  readonly connectionString: string;
  readonly schema?: TSchema;
  readonly casing?: Casing;
  readonly sessionOptions?: SessionOptions;
  readonly poolMax?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
  readonly action: (session: DrizzlePgSession<TSchema>) => Promise<TResult>;
};
