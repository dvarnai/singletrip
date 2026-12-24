import type { CompiledQueryPayload } from "./compiled-query-payload.ts";

export type ReadBatchItem<TResult = unknown> = {
  readonly label: string;
  readonly payload: CompiledQueryPayload;
  readonly columnCastModes?: readonly ("json" | "text")[];
  readonly decodeRows: (rows: readonly (readonly unknown[])[]) => TResult;
};
