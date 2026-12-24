import type { Casing } from "drizzle-orm";
import type { PostgresSingleTripSession } from "../../../connectors/postgres/index.ts";
import type { SessionOptions } from "../../../core/types/session-options.ts";
import type { HyperdriveBinding } from "../interfaces/hyperdrive-binding.ts";

export type HyperdriveSessionRequest<TSchema extends Record<string, unknown>, TResult> = {
  readonly binding: HyperdriveBinding;
  readonly schema?: TSchema;
  readonly casing?: Casing;
  readonly sessionOptions?: SessionOptions;
  readonly poolMax?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
  readonly action: (session: PostgresSingleTripSession<TSchema>) => Promise<TResult>;
};
