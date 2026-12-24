import type { CompiledQueryPayload } from "./compiled-query-payload.ts";

export type QuerySource =
  | CompiledQueryPayload
  | {
      readonly toSQL: () => {
        readonly sql: string;
        readonly params: readonly unknown[];
      };
    }
  | {
      readonly compile: () => {
        readonly sql: string;
        readonly parameters: readonly unknown[];
      };
    };
