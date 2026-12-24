import type { SessionOptions } from "../../../core/types/session-options.ts";
import type { HyperdriveBinding } from "../interfaces/hyperdrive-binding.ts";

export type OpenHyperdriveSessionConfig = {
  readonly binding: HyperdriveBinding;
  readonly sessionOptions?: SessionOptions;
  readonly poolMax?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
};
