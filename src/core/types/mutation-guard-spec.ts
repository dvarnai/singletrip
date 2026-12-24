import type { CompiledQueryPayload } from "./compiled-query-payload.ts";

export type MutationGuardSpec = {
  readonly name: string;
  readonly query: CompiledQueryPayload;
};
