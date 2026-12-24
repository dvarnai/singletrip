import { InteractiveTransactionForbiddenError } from "../../core/errors/interactive-transaction-forbidden-error.ts";
import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { MutationStepDescriptor } from "../../core/interfaces/mutation-step-descriptor.ts";
import { normalizeQuerySource } from "../../core/query-source.ts";
import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import { describePgStatement } from "./pg-sql-classifier.ts";
import type { PgRawStepConfig } from "./types/pg-raw-step-config.ts";

function inspectNestedStatement(sql: string) {
  const statement = describePgStatement(sql);
  if (statement.kind === "transaction-control") {
    throw new InteractiveTransactionForbiddenError();
  }
  if (statement.unsupported || statement.requiresTopLevel) {
    throw new UnsupportedCapabilityError(
      "postgresql",
      "multiple statements, modifying CTEs, MERGE or CALL within a mutation step",
    );
  }
  return statement;
}

export class PgRawStepFactory {
  public raw<TRow = Record<string, unknown>>(
    config: PgRawStepConfig<TRow>,
  ): MutationStepDescriptor<readonly TRow[]> {
    return {
      toMutationStepSpec: (name: string): MutationStepSpec<readonly TRow[]> => {
        const unguarded = normalizeQuerySource(config.unguarded);
        const statement = inspectNestedStatement(unguarded.sql);
        const hasReturning = config.hasReturning ?? statement.hasReturning;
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
            const guarded = normalizeQuerySource(guardedFn(guardPredicateSql));
            inspectNestedStatement(guarded.sql);
            return guarded;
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
