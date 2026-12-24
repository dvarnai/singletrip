import type { SessionOptions } from "../../../core/types/session-options.ts";
import type { PgSingleTripSession } from "./pg-single-trip-session.ts";

export type PgPoolSessionRequest<TResult> = {
  readonly connectionString: string;
  readonly sessionOptions?: SessionOptions;
  readonly poolMax?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
  readonly action: (session: PgSingleTripSession) => Promise<TResult>;
};
