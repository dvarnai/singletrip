import type { SessionOptions } from "../../../core/types/session-options.ts";
import type { PgDriverClient } from "../interfaces/pg-driver-client.ts";

export type PgSessionConfig = {
  readonly client: PgDriverClient;
  readonly sessionOptions?: SessionOptions;
};
