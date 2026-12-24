import { isCteColumnToken } from "../../core/symbolic-cte-proxy.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { CompositeForeignKeyMetadata } from "../../core/types/composite-foreign-key-metadata.ts";
import type { FuseStepEntry } from "../../core/types/fuse-step-entry.ts";
import type { TableOptimizerMetadata } from "../../core/types/table-optimizer-metadata.ts";
import { camelToSnakeCase, quotePgIdent } from "./pg-fuse-guard-compiler.ts";
import { stripPgCommentsAndLiterals } from "./pg-parameter-rewriter.ts";
import { parseOptimizablePgSelect } from "./pg-simple-select-parser.ts";
import { injectPgWriteGuardPredicate } from "./pg-write-guard-injector.ts";
import type { SimplePgSelectAst } from "./types/simple-pg-select-ast.ts";

function resolveSourceSqlColumn(
  sourceStep: FuseStepEntry | undefined,
  jsProp: string,
  columnNameResolver: ((prop: string) => string) | undefined,
): string {
  const mapped = sourceStep?.fieldToColumnMap?.[jsProp];
  if (mapped) {
    return mapped;
  }
  if (columnNameResolver) {
    return columnNameResolver(jsProp);
  }
  if (
    sourceStep &&
    /[A-Z]/u.test(jsProp) &&
    !sourceStep.payload.sql.includes(`"${jsProp}"`)
  ) {
    const snake = camelToSnakeCase(jsProp);
    if (
      sourceStep.payload.sql.includes(snake) ||
      /\bselect\s+\*/iu.test(sourceStep.payload.sql)
    ) {
      return snake;
    }
  }
  return jsProp;
}

function appendEqualityPredicateToSelect(
  sqlText: string,
  tableAlias: string,
  columnName: string,
  paramSlot: number,
): string {
  const pred = `${quotePgIdent(tableAlias)}.${quotePgIdent(columnName)} = $${String(paramSlot)}`;
  const limitMatch = /\s+LIMIT\s+(?:\$\d+|\d+)\s*;?\s*$/iu.exec(sqlText);
  if (limitMatch) {
    const head = sqlText.slice(0, limitMatch.index);
    const tail = sqlText.slice(limitMatch.index);
    return /\bWHERE\b/iu.test(head)
      ? `${head} AND ${pred}${tail}`
      : `${head} WHERE ${pred}${tail}`;
  }
  return /\bWHERE\b/iu.test(sqlText)
    ? `${sqlText} AND ${pred}`
    : `${sqlText} WHERE ${pred}`;
}

function findMatchingReferencedStepId(options: {
  readonly fk: CompositeForeignKeyMetadata;
  readonly ast: SimplePgSelectAst;
  readonly params: readonly unknown[];
  readonly tableByStepId: ReadonlyMap<string, string>;
  readonly stepById: ReadonlyMap<string, FuseStepEntry>;
  readonly columnNameResolver: ((prop: string) => string) | undefined;
}): string | undefined {
  if (
    options.fk.columns.length < 2 ||
    options.fk.columns.length !== options.fk.referencedColumns.length
  ) {
    return undefined;
  }
  for (const [colIdx, localCol] of options.fk.columns.entries()) {
    const refCol = options.fk.referencedColumns[colIdx];
    const conj = options.ast.conjuncts.find(
      (c) => c.operator === "=" && c.columnName === localCol,
    );
    if (!conj || !refCol) {
      continue;
    }
    const paramVal = options.params[(conj.paramIndices[0] ?? 1) - 1];
    if (
      isCteColumnToken(paramVal) &&
      paramVal.__singletripCteToken === "scalar" &&
      options.tableByStepId.get(paramVal.stepId) === options.fk.referencedTable
    ) {
      const tokenSqlCol = resolveSourceSqlColumn(
        options.stepById.get(paramVal.stepId),
        paramVal.propertyPath[0] ?? "",
        options.columnNameResolver,
      );
      if (tokenSqlCol === refCol) {
        return paramVal.stepId;
      }
    }
  }
  return undefined;
}

function propagateOntoReadStep(options: {
  readonly step: FuseStepEntry;
  readonly schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>>;
  readonly columnNameResolver: ((prop: string) => string) | undefined;
  readonly stepById: ReadonlyMap<string, FuseStepEntry>;
  readonly tableByStepId: Map<string, string>;
  readonly knownEqualities: Map<string, unknown>;
}): CompiledQueryPayload {
  let payload = options.step.payload;
  const ast = parseOptimizablePgSelect(payload.sql, payload.params);
  if (!ast) {
    return payload;
  }

  options.tableByStepId.set(options.step.id, ast.tableName);
  const existingEqCols = new Set(ast.conjuncts.map((c) => c.columnName));

  for (const conj of ast.conjuncts) {
    if (conj.operator === "=") {
      const val = payload.params[(conj.paramIndices[0] ?? 1) - 1];
      if (!isCteColumnToken(val) && val !== undefined && val !== null) {
        options.knownEqualities.set(`${options.step.id}.${conj.columnName}`, val);
      }
    }
  }

  const fks = options.schemaMetadata[ast.tableName]?.compositeForeignKeys;
  if (!fks) {
    return payload;
  }

  for (const fk of fks) {
    const matchedRefStepId = findMatchingReferencedStepId({
      fk,
      ast,
      params: payload.params,
      tableByStepId: options.tableByStepId,
      stepById: options.stepById,
      columnNameResolver: options.columnNameResolver,
    });
    if (!matchedRefStepId) {
      continue;
    }
    for (const [colIdx, localCol] of fk.columns.entries()) {
      const refCol = fk.referencedColumns[colIdx];
      if (!localCol || !refCol || existingEqCols.has(localCol)) {
        continue;
      }
      const propagatedValue = options.knownEqualities.get(
        `${matchedRefStepId}.${refCol}`,
      );
      if (propagatedValue !== undefined) {
        const newParams = [...payload.params, propagatedValue];
        const newSql = appendEqualityPredicateToSelect(
          payload.sql,
          ast.tableAlias,
          localCol,
          newParams.length,
        );
        payload = { sql: newSql, params: newParams };
        existingEqCols.add(localCol);
        options.knownEqualities.set(`${options.step.id}.${localCol}`, propagatedValue);
      }
    }
  }
  return payload;
}

function sqlAlreadyMentionsColumn(sqlWithoutLiterals: string, colName: string): boolean {
  const escaped = colName.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`(?:"${escaped}"|\\b${escaped}\\b)`, "iu");
  return pattern.test(sqlWithoutLiterals);
}

function extractWriteTableAndAlias(
  sqlText: string,
): { readonly tableName: string; readonly tableAlias: string } | null {
  const match =
    /^\s*(?:update|delete\s+from)\s+(?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))(?:\s+(?:AS\s+)?(?:"([^"]+)"|(?!(?:SET|WHERE|USING|FROM|RETURNING)\b)([A-Za-z_][A-Za-z0-9_]*)))?/iu.exec(
      sqlText,
    );
  const tableName = match?.[1] ?? match?.[2]?.toLowerCase();
  if (!tableName) {
    return null;
  }
  const tableAlias = match?.[3] ?? match?.[4]?.toLowerCase() ?? tableName;
  return { tableName, tableAlias };
}

function propagateOntoWriteStep(options: {
  readonly step: FuseStepEntry;
  readonly schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>>;
  readonly tableByStepId: ReadonlyMap<string, string>;
  readonly knownEqualities: ReadonlyMap<string, unknown>;
}): CompiledQueryPayload {
  let payload = options.step.payload;
  const target = extractWriteTableAndAlias(payload.sql);
  const fks = target
    ? options.schemaMetadata[target.tableName]?.compositeForeignKeys
    : undefined;
  if (!target || !fks) {
    return payload;
  }

  for (const fk of fks) {
    for (const paramVal of payload.params) {
      if (
        !isCteColumnToken(paramVal) ||
        options.tableByStepId.get(paramVal.stepId) !== fk.referencedTable
      ) {
        continue;
      }
      for (const [colIdx, localCol] of fk.columns.entries()) {
        const refCol = fk.referencedColumns[colIdx];
        const stripped = stripPgCommentsAndLiterals(payload.sql);
        if (!localCol || !refCol || sqlAlreadyMentionsColumn(stripped, localCol)) {
          continue;
        }
        const propagated = options.knownEqualities.get(`${paramVal.stepId}.${refCol}`);
        if (propagated !== undefined) {
          const newParams = [...payload.params, propagated];
          const newSql = injectPgWriteGuardPredicate(
            payload.sql,
            `${quotePgIdent(target.tableAlias)}.${quotePgIdent(localCol)} = $${String(newParams.length)}`,
          );
          payload = { sql: newSql, params: newParams };
        }
      }
    }
  }
  return payload;
}

export function propagateCompositeKeyPredicates(
  steps: readonly FuseStepEntry[],
  schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>> | undefined,
  columnNameResolver: ((prop: string) => string) | undefined,
  enabled: boolean,
): readonly FuseStepEntry[] {
  if (!enabled || !schemaMetadata || steps.length < 2) {
    return steps;
  }

  const stepById = new Map<string, FuseStepEntry>();
  const tableByStepId = new Map<string, string>();
  const knownEqualities = new Map<string, unknown>();

  return steps.map((step) => {
    const newPayload =
      step.kind === "read"
        ? propagateOntoReadStep({
            step,
            schemaMetadata,
            columnNameResolver,
            stepById,
            tableByStepId,
            knownEqualities,
          })
        : propagateOntoWriteStep({
            step,
            schemaMetadata,
            tableByStepId,
            knownEqualities,
          });

    const updated = newPayload === step.payload ? step : { ...step, payload: newPayload };
    stepById.set(updated.id, updated);
    return updated;
  });
}
