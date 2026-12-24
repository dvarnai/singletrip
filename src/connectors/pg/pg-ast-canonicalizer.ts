import { serializeParamValue } from "../../core/batch-read-deduplicator.ts";
import type { CanonicalReadAst } from "../../core/types/canonical-read-ast.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import { parseOptimizablePgSelect } from "./pg-simple-select-parser.ts";
import type { SimplePgWhereConjunct } from "./types/simple-pg-where-conjunct.ts";

function canonicalizeSetValues(values: readonly unknown[]): string | null {
  const serialized: string[] = [];
  for (const val of values) {
    const ser = serializeParamValue(val);
    if (ser === null) {
      return null;
    }
    serialized.push(ser);
  }
  const uniqueSorted = [...new Set(serialized)].sort();
  if (uniqueSorted.length === 1 && uniqueSorted[0] !== "null") {
    return `=${uniqueSorted[0] ?? ""}`;
  }
  return `IN[${uniqueSorted.join(",")}]`;
}

function canonicalizeSingleConjunct(
  conj: SimplePgWhereConjunct,
  params: readonly unknown[],
): string | null {
  if (conj.operator === "=") {
    const slot = conj.paramIndices[0];
    if (slot === undefined) {
      return null;
    }
    const ser = serializeParamValue(params[slot - 1]);
    return ser !== null ? `${conj.columnName}=${ser}` : null;
  }

  if (conj.operator === "IN") {
    const rawValues = conj.paramIndices.map((slot) => params[slot - 1]);
    const setKey = canonicalizeSetValues(rawValues);
    return setKey !== null ? `${conj.columnName}${setKey}` : null;
  }

  const anySlot = conj.paramIndices[0];
  const anyVal = anySlot !== undefined ? params[anySlot - 1] : undefined;
  if (Array.isArray(anyVal)) {
    const setKey = canonicalizeSetValues(anyVal);
    return setKey !== null ? `${conj.columnName}${setKey}` : null;
  }
  // Symbolic CTE set token (e.g. from `.map()` inside `@fused`)
  const tokenSer = serializeParamValue(anyVal);
  return tokenSer !== null ? `${conj.columnName}=ANY(${tokenSer})` : null;
}

export function canonicalizePgReadPayload(
  payload: CompiledQueryPayload,
): CanonicalReadAst | null {
  const ast = parseOptimizablePgSelect(payload.sql, payload.params);
  // SELECT 1 and SELECT true have distinct labels and result types.
  if (!ast || (!ast.selectAll && ast.columns.length === 0)) {
    return null;
  }

  // Duplicate underlying column projections in a single positional SELECT (e.g. `SELECT id, id`)
  // keep positional multiplicity out of set-based remapping conservatively.
  const seenCols = new Set<string>();
  for (const col of ast.columns) {
    if (seenCols.has(col.columnName)) {
      return null;
    }
    seenCols.add(col.columnName);
  }

  const canonicalConjuncts: string[] = [];
  for (const conj of ast.conjuncts) {
    const encoded = canonicalizeSingleConjunct(conj, payload.params);
    if (encoded === null) {
      return null;
    }
    canonicalConjuncts.push(encoded);
  }
  const whereKey = [...new Set(canonicalConjuncts)].sort();
  const projKey = ast.selectAll ? "*" : [...seenCols].sort();

  return {
    semanticKey: `pg-ast|${JSON.stringify([ast.tableName, projKey, whereKey, ast.hasLimitOne])}`,
    selectAll: ast.selectAll,
    columns: ast.columns,
  };
}
