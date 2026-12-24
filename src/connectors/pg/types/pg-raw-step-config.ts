import type { MutationStepKind } from "../../../core/types/mutation-step-kind.ts";
import type { QuerySource } from "../../../core/types/query-source.ts";

export type PgRawStepConfig<TRow = Record<string, unknown>> = {
  readonly kind?: MutationStepKind;
  readonly unguarded: QuerySource;
  readonly guarded?: (guardPredicateSql: string) => QuerySource;
  readonly hasReturning?: boolean;
  readonly mapRows?: (rows: readonly Record<string, unknown>[]) => readonly TRow[];
};
