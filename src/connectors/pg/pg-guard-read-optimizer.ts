import type { BatchOptimizerOptions } from "../../core/types/batch-optimizer-options.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import type { TableOptimizerMetadata } from "../../core/types/table-optimizer-metadata.ts";
import { quotePgIdent } from "./pg-fuse-guard-compiler.ts";
import { offsetPgParameters, stripTrailingSemicolon } from "./pg-parameter-rewriter.ts";
import { parseOptimizablePgSelect } from "./pg-simple-select-parser.ts";
import type { GuardReusePlan } from "./types/guard-reuse-plan.ts";
import type { SimplePgSelectAst } from "./types/simple-pg-select-ast.ts";

function matchesPrimaryKey(
  ast: SimplePgSelectAst,
  schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>> | undefined,
): boolean {
  if (!schemaMetadata || !Object.hasOwn(schemaMetadata, ast.tableName)) {
    return false;
  }
  const tableMeta = schemaMetadata[ast.tableName];
  if (tableMeta?.tableName !== ast.tableName || tableMeta.primaryKey.length === 0) {
    return false;
  }
  const eqCols = new Set(
    ast.conjuncts.filter((c) => c.operator === "=").map((c) => c.columnName),
  );
  return tableMeta.primaryKey.every((pk) => eqCols.has(pk));
}

function findColumnOutputAlias(ast: SimplePgSelectAst, colName: string): string | null {
  if (ast.selectAll) {
    return colName;
  }
  const found = ast.columns.find((col) => col.columnName === colName);
  return found ? found.outputAlias : null;
}

function isSafeGuardReuseScalar(val: unknown): boolean {
  if (typeof val === "string" || typeof val === "boolean" || typeof val === "bigint") {
    return true;
  }
  return typeof val === "number" && !Number.isNaN(val);
}

function guardCanReuseRead(
  guardAst: SimplePgSelectAst,
  guardParams: readonly unknown[],
  readAst: SimplePgSelectAst,
  readParams: readonly unknown[],
):
  | readonly {
      readonly outputAlias: string;
      readonly operator: "=";
      readonly paramValue: unknown;
    }[]
  | null {
  if (guardAst.tableName !== readAst.tableName || readAst.conjuncts.length === 0) {
    return null;
  }
  if (!readAst.conjuncts.every((c) => c.operator === "=")) {
    return null;
  }

  for (const readConj of readAst.conjuncts) {
    const readVal = readParams[(readConj.paramIndices[0] ?? 1) - 1];
    if (!isSafeGuardReuseScalar(readVal)) {
      return null;
    }
    const matchingGuardConj = guardAst.conjuncts.find(
      (gc) =>
        gc.operator === "=" &&
        gc.columnName === readConj.columnName &&
        guardParams[(gc.paramIndices[0] ?? 1) - 1] === readVal,
    );
    if (!matchingGuardConj) {
      return null;
    }
  }

  const residualPredicates: {
    readonly outputAlias: string;
    readonly operator: "=";
    readonly paramValue: unknown;
  }[] = [];

  for (const guardConj of guardAst.conjuncts) {
    if (guardConj.operator !== "=") {
      return null;
    }
    const gVal = guardParams[(guardConj.paramIndices[0] ?? 1) - 1];
    if (!isSafeGuardReuseScalar(gVal)) {
      return null;
    }
    const alreadyCovered = readAst.conjuncts.some(
      (rc) =>
        rc.columnName === guardConj.columnName &&
        readParams[(rc.paramIndices[0] ?? 1) - 1] === gVal,
    );
    if (alreadyCovered) {
      continue;
    }
    const outAlias = findColumnOutputAlias(readAst, guardConj.columnName);
    if (!outAlias) {
      return null;
    }
    residualPredicates.push({
      outputAlias: outAlias,
      operator: "=",
      paramValue: gVal,
    });
  }

  return residualPredicates;
}

function isGuard(item: ReadBatchItem): boolean {
  return item.label.startsWith("guard:");
}

function findCandidates(
  items: readonly ReadBatchItem[],
  schemaMeta: Readonly<Record<string, TableOptimizerMetadata>> | undefined,
) {
  const candidateReads: {
    readonly index: number;
    readonly ast: SimplePgSelectAst;
    readonly unique: boolean;
    readonly params: readonly unknown[];
  }[] = [];

  for (const [idx, item] of items.entries()) {
    if (isGuard(item) || item.columnCastModes?.length) {
      continue;
    }
    const ast = parseOptimizablePgSelect(item.payload.sql, item.payload.params);
    if (!ast) {
      continue;
    }
    const unique = matchesPrimaryKey(ast, schemaMeta);
    if (ast.hasLimitOne || unique) {
      candidateReads.push({ index: idx, ast, unique, params: item.payload.params });
    }
  }

  return candidateReads;
}

export function planReadEnvelopeGuardReuse(
  items: readonly ReadBatchItem[],
): GuardReusePlan | null {
  const { singletripOptimizerOptions, singletripSchemaMetadata } =
    items[0]?.driverOptions ?? {};
  const optimizerOpts = singletripOptimizerOptions as BatchOptimizerOptions | undefined;
  if (optimizerOpts?.reusePkReadsForGuards === false || !items.some(isGuard)) {
    return null;
  }
  const schemaMeta = singletripSchemaMetadata as
    Readonly<Record<string, TableOptimizerMetadata>> | undefined;

  const candidateReads = findCandidates(items, schemaMeta);
  if (candidateReads.length === 0) {
    return null;
  }

  const sharedReadIndices = new Map<number, string>();
  const guardRewrites = new Map<
    number,
    {
      readonly cteName: string;
      readonly residualPredicates: readonly {
        readonly outputAlias: string;
        readonly paramValue: unknown;
      }[];
    }
  >();

  for (const [idx, item] of items.entries()) {
    if (!isGuard(item)) {
      continue;
    }
    const gAst = parseOptimizablePgSelect(item.payload.sql, item.payload.params);
    if (!gAst) {
      continue;
    }
    for (const readCand of candidateReads) {
      const residual = guardCanReuseRead(
        gAst,
        item.payload.params,
        readCand.ast,
        readCand.params,
      );
      // LIMIT 1 chooses one candidate. A different matching row might
      // satisfy an additional guard condition, unless the key is unique.
      if (residual !== null && (!residual.length || readCand.unique)) {
        let cteName = sharedReadIndices.get(readCand.index);
        if (!cteName) {
          cteName = `_st_shared_r${String(readCand.index)}`;
          sharedReadIndices.set(readCand.index, cteName);
        }
        guardRewrites.set(idx, { cteName, residualPredicates: residual });
        break;
      }
    }
  }

  if (guardRewrites.size === 0) {
    return null;
  }
  return { sharedReadIndices, guardRewrites };
}

export function buildGuardReusedQuery(
  cteName: string,
  residualPredicates: readonly {
    readonly outputAlias: string;
    readonly paramValue: unknown;
  }[],
  outParams: unknown[],
): CompiledQueryPayload {
  if (residualPredicates.length === 0) {
    return {
      sql: `SELECT 1 FROM ${quotePgIdent(cteName)}`,
      params: outParams,
    };
  }
  const clauses = residualPredicates.map((pred) => {
    outParams.push(pred.paramValue);
    return `${quotePgIdent(cteName)}.${quotePgIdent(pred.outputAlias)} = $${String(outParams.length)}`;
  });
  return {
    sql: `SELECT 1 FROM ${quotePgIdent(cteName)} WHERE ${clauses.join(" AND ")}`,
    params: outParams,
  };
}

export function buildSharedReadCteDef(
  cteName: string,
  item: ReadBatchItem,
  outParams: unknown[],
): string {
  const clean = stripTrailingSemicolon(item.payload.sql);
  const shifted = offsetPgParameters(clean, outParams.length);
  outParams.push(...item.payload.params);
  return `${quotePgIdent(cteName)} AS (${shifted})`;
}
