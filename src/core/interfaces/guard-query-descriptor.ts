import type { CompiledQueryPayload } from "../types/compiled-query-payload.ts";

export interface GuardQueryDescriptor {
  toSQL(): CompiledQueryPayload;
}
