import type { CompiledQueryPayload } from "./compiled-query-payload.ts";

export type FuseStepEntry = {
  readonly id: string;
  readonly kind: "read" | "write";
  readonly label: string;
  readonly payload: CompiledQueryPayload;
  readonly resultMode: "array" | "object";
  readonly driverOptions?: Readonly<Record<string, unknown>>;
  readonly columnCastModes?: readonly ("json" | "text")[];
  readonly fieldToColumnMap?: Readonly<Record<string, string>>;
  readonly hasReturning: boolean;
  readonly gateOnGuardId?: string;
  readonly decodeRows: (rows: readonly unknown[]) => unknown;
};
