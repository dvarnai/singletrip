import type { Casing } from "drizzle-orm";
import type { SessionOptions } from "../../../core/types/session-options.ts";
import type { HyperdriveBinding } from "../interfaces/hyperdrive-binding.ts";

export type OpenHyperdriveSessionConfig<
  TSchema extends Record<string, unknown> = Record<string, never>,
> = {
  readonly binding: HyperdriveBinding;
  readonly schema?: TSchema;
  readonly casing?: Casing;
  readonly sessionOptions?: SessionOptions;
  readonly poolMax?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
};
