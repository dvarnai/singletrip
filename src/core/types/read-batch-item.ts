import type { CompiledQueryPayload } from "./compiled-query-payload.ts";

export type ReadBatchItem<TResult = unknown> = {
  readonly label: string;
  readonly payload: CompiledQueryPayload;
  readonly resultMode?: "array" | "object";
  readonly columnCastModes?: readonly ("json" | "text")[];
  readonly fieldToColumnMap?: Readonly<Record<string, string>>;
  readonly driverOptions?: Readonly<Record<string, unknown>>;
  readonly decodeRows: (rows: readonly unknown[]) => TResult;
};
