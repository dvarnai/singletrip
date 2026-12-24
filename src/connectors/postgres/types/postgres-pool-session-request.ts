import type { Casing } from "drizzle-orm";
import type { SessionOptions } from "../../../core/types/session-options.ts";
import type { PostgresSingleTripSession } from "./postgres-single-trip-session.ts";

export type PostgresPoolSessionRequest<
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
  readonly action: (session: PostgresSingleTripSession<TSchema>) => Promise<TResult>;
};
