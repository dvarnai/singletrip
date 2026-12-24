import type { MutationStepDescriptor } from "../../core/interfaces/mutation-step-descriptor.ts";
import { normalizeQuerySource } from "../../core/query-source.ts";
import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import type { PgRawStepConfig } from "./types/pg-raw-step-config.ts";

export class PgRawStepFactory {
  public raw<TRow = Record<string, unknown>>(
    config: PgRawStepConfig<TRow>,
  ): MutationStepDescriptor<readonly TRow[]> {
    return {
      toMutationStepSpec: (name: string): MutationStepSpec<readonly TRow[]> => {
        const unguarded = normalizeQuerySource(config.unguarded);
        const hasReturning = config.hasReturning ?? /\breturning\b/iu.test(unguarded.sql);
        const guardedFn = config.guarded;

        return {
          name,
          kind: config.kind ?? "update",
          unguardedQuery: unguarded,
          buildGuardedQuery: (guardPredicateSql: string) => {
            if (!guardedFn) {
              throw new Error(
                `Raw mutation step "${name}" requires a guarded(guardPredicateSql) builder when used with guards.`,
              );
            }
            return normalizeQuerySource(guardedFn(guardPredicateSql));
          },
          resultMode: "object",
          columnCastModes: [],
          hasReturning,
          decodeRows: (rows) => {
            const objectRows = rows as readonly Record<string, unknown>[];
            return config.mapRows
              ? config.mapRows(objectRows)
              : (objectRows as readonly TRow[]);
          },
        };
      },
    };
  }
}
