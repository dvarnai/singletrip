import type { CompiledQueryPayload } from "./compiled-query-payload.ts";
import type { MutationStepKind } from "./mutation-step-kind.ts";

export type MutationStepSpec<TResult = unknown> = {
  readonly name: string;
  readonly kind: MutationStepKind;
  readonly unguardedQuery: CompiledQueryPayload;
  readonly buildGuardedQuery: (guardPredicateSql: string) => CompiledQueryPayload;
  readonly resultMode?: "array" | "object";
  readonly driverOptions?: Readonly<Record<string, unknown>>;
  readonly columnCastModes: readonly ("json" | "text")[];
  readonly fieldToColumnMap?: Readonly<Record<string, string>>;
  readonly hasReturning: boolean;
  readonly decodeRows: (rows: readonly unknown[]) => TResult;
};
