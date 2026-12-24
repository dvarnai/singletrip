import { hasVolatileSqlFunction } from "../../core/batch-read-deduplicator.ts";
import { stripTrailingSemicolon } from "./pg-parameter-rewriter.ts";
import { skipPgLiteralOrComment } from "./pg-write-guard-injector.ts";
import type { SimplePgSelectAst } from "./types/simple-pg-select-ast.ts";
import type { SimplePgSelectColumn } from "./types/simple-pg-select-column.ts";
import type { SimplePgWhereConjunct } from "./types/simple-pg-where-conjunct.ts";
import type { TopLevelKeywordToken } from "./types/top-level-keyword-token.ts";

const FORBIDDEN_KEYWORDS = new Set([
  "DISTINCT",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
  "GROUP",
  "HAVING",
  "WINDOW",
  "OVER",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "OFFSET",
  "ORDER",
  "FOR",
  "LATERAL",
  "FETCH",
  "ONLY",
  "TABLESAMPLE",
  "INTO",
  "LOCK",
  "VALUES",
]);

function unquotePgIdent(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return null;
}

function scanSelectTopLevelKeywords(sqlText: string): readonly TopLevelKeywordToken[] {
  const tokens: TopLevelKeywordToken[] = [];
  let depth = 0;
  let index = 0;

  while (index < sqlText.length) {
    const jumped = skipPgLiteralOrComment(sqlText, index);
    if (jumped > index) {
      index = jumped;
      continue;
    }
    const ch = sqlText[index] ?? "";
    if (ch === "(") {
      depth += 1;
      index += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      index += 1;
    } else if (depth === 0 && /[A-Za-z_]/u.test(ch)) {
      let end = index + 1;
      while (end < sqlText.length && /[A-Za-z0-9_]/u.test(sqlText[end] ?? "")) {
        end += 1;
      }
      tokens.push({
        word: sqlText.slice(index, end).toUpperCase(),
        start: index,
        end,
      });
      index = end;
    } else {
      index += 1;
    }
  }
  return tokens;
}

function stripOuterBalancedParens(segment: string): string {
  let current = segment.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let enclosesWhole = true;
    let idx = 0;
    while (idx < current.length) {
      const jumped = skipPgLiteralOrComment(current, idx);
      if (jumped > idx) {
        idx = jumped;
        continue;
      }
      if (current[idx] === "(") {
        depth += 1;
      } else if (current[idx] === ")") {
        depth -= 1;
        if (depth === 0 && idx < current.length - 1) {
          enclosesWhole = false;
          break;
        }
      }
      idx += 1;
    }
    if (!enclosesWhole || depth !== 0) {
      break;
    }
    current = current.slice(1, -1).trim();
  }
  return current;
}

function splitTopLevelCommas(segment: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let idx = 0;
  while (idx < segment.length) {
    const jumped = skipPgLiteralOrComment(segment, idx);
    if (jumped > idx) {
      idx = jumped;
      continue;
    }
    if (segment[idx] === "(") {
      depth += 1;
    } else if (segment[idx] === ")") {
      depth = Math.max(0, depth - 1);
    } else if (segment[idx] === "," && depth === 0) {
      parts.push(segment.slice(start, idx).trim());
      start = idx + 1;
    }
    idx += 1;
  }
  const tail = segment.slice(start).trim();
  if (tail) {
    parts.push(tail);
  }
  return parts;
}

function parseFromClause(
  fromSegment: string,
): { readonly tableName: string; readonly tableAlias: string } | null {
  if (fromSegment.includes(",") || fromSegment.includes("(")) {
    return null;
  }
  const match =
    /^(?:(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s+(?:AS\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*))?$/iu.exec(
      fromSegment.trim(),
    );
  if (!match?.[1]) {
    return null;
  }
  const tableName = unquotePgIdent(match[1]);
  if (!tableName) {
    return null;
  }
  const tableAlias = match[2] ? unquotePgIdent(match[2]) : tableName;
  if (!tableAlias) {
    return null;
  }
  return { tableName, tableAlias };
}

function qualifierMatchesTable(
  rawQualifier: string | undefined,
  expectedAlias: string,
): boolean {
  if (!rawQualifier) {
    return true;
  }
  return unquotePgIdent(rawQualifier) === expectedAlias;
}

function parseProjectionColumns(
  projSegment: string,
  expectedAlias: string,
): {
  readonly selectAll: boolean;
  readonly columns: readonly SimplePgSelectColumn[];
} | null {
  const trimmed = projSegment.trim();
  if (trimmed === "*") {
    return { selectAll: true, columns: [] };
  }
  if (trimmed === "1" || /^true$/iu.test(trimmed)) {
    return { selectAll: false, columns: [] };
  }
  const starQualMatch = /^("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\.\*$/u.exec(trimmed);
  if (starQualMatch) {
    return qualifierMatchesTable(starQualMatch[1], expectedAlias)
      ? { selectAll: true, columns: [] }
      : null;
  }
  const items = splitTopLevelCommas(trimmed);
  if (items.length === 0) {
    return null;
  }
  const columns: SimplePgSelectColumn[] = [];
  const seenOutputAliases = new Set<string>();
  for (const item of items) {
    if (item.includes("(") || item.includes("::")) {
      return null;
    }
    const colMatch =
      /^(?:("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s+AS\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*))?$/iu.exec(
        item.trim(),
      );
    if (!colMatch?.[2] || !qualifierMatchesTable(colMatch[1], expectedAlias)) {
      return null;
    }
    const colName = unquotePgIdent(colMatch[2]);
    const aliasName = colMatch[3] ? unquotePgIdent(colMatch[3]) : colName;
    if (!colName || !aliasName || seenOutputAliases.has(aliasName)) {
      return null;
    }
    seenOutputAliases.add(aliasName);
    columns.push({ columnName: colName, outputAlias: aliasName });
  }
  return { selectAll: false, columns };
}

function splitTopLevelAndConjuncts(whereSegment: string): readonly string[] | null {
  const unwrapped = stripOuterBalancedParens(whereSegment);
  const tokens = scanSelectTopLevelKeywords(unwrapped);
  if (tokens.some((tok) => tok.word === "OR")) {
    return null;
  }
  const andTokens = tokens.filter((tok) => tok.word === "AND");
  if (andTokens.length === 0) {
    return [unwrapped];
  }
  const parts: string[] = [];
  let start = 0;
  for (const andTok of andTokens) {
    parts.push(stripOuterBalancedParens(unwrapped.slice(start, andTok.start)));
    start = andTok.end;
  }
  parts.push(stripOuterBalancedParens(unwrapped.slice(start)));
  return parts;
}

function parseSingleConjunct(
  raw: string,
  expectedAlias: string,
): SimplePgWhereConjunct | null {
  const eqMatch =
    /^(?:("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\s*=\s*\$(\d+)$/u.exec(
      raw,
    );
  if (eqMatch?.[2] && eqMatch[3] && qualifierMatchesTable(eqMatch[1], expectedAlias)) {
    const col = unquotePgIdent(eqMatch[2]);
    return col
      ? {
          columnName: col,
          operator: "=",
          paramIndices: [Number(eqMatch[3])],
          rawPredicate: raw,
        }
      : null;
  }

  const anyMatch =
    /^(?:("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\s*=\s*ANY\s*\(\s*\$(\d+)(?:::[A-Za-z0-9_[\]"]+)?\s*\)$/iu.exec(
      raw,
    );
  if (anyMatch?.[2] && anyMatch[3] && qualifierMatchesTable(anyMatch[1], expectedAlias)) {
    const col = unquotePgIdent(anyMatch[2]);
    return col
      ? {
          columnName: col,
          operator: "ANY",
          paramIndices: [Number(anyMatch[3])],
          rawPredicate: raw,
        }
      : null;
  }

  const inMatch =
    /^(?:("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\s+IN\s*\(([\s$,0-9]+)\)$/iu.exec(
      raw,
    );
  if (inMatch?.[2] && inMatch[3] && qualifierMatchesTable(inMatch[1], expectedAlias)) {
    const col = unquotePgIdent(inMatch[2]);
    const paramSlots = inMatch[3]
      .split(",")
      .map((s) => /^\$(\d+)$/u.exec(s.trim())?.[1])
      .filter((s): s is string => s !== undefined)
      .map(Number);
    if (col && paramSlots.length > 0) {
      return {
        columnName: col,
        operator: "IN",
        paramIndices: paramSlots,
        rawPredicate: raw,
      };
    }
  }

  return null;
}

function parseOptionalLimitOne(
  clean: string,
  limitEndIndex: number | undefined,
  params: readonly unknown[] | undefined,
): boolean | null {
  if (limitEndIndex === undefined) {
    return false;
  }
  const limitExpr = clean.slice(limitEndIndex).trim();
  if (limitExpr === "1") {
    return true;
  }
  const paramLim = /^\$(\d+)$/u.exec(limitExpr);
  if (paramLim?.[1] && params?.[Number(paramLim[1]) - 1] === 1) {
    return true;
  }
  return null;
}

function parseOptionalWhereConjuncts(
  clean: string,
  whereEndIndex: number | undefined,
  limitStartIndex: number | undefined,
  expectedAlias: string,
  paramCount: number | undefined,
): readonly SimplePgWhereConjunct[] | null {
  if (whereEndIndex === undefined) {
    return [];
  }
  const whereClauseEnd = limitStartIndex ?? clean.length;
  const rawParts = splitTopLevelAndConjuncts(clean.slice(whereEndIndex, whereClauseEnd));
  if (!rawParts) {
    return null;
  }
  const conjuncts: SimplePgWhereConjunct[] = [];
  for (const part of rawParts) {
    const parsed = parseSingleConjunct(part, expectedAlias);
    if (!parsed) {
      return null;
    }
    if (
      paramCount !== undefined &&
      parsed.paramIndices.some((slot) => slot < 1 || slot > paramCount)
    ) {
      return null;
    }
    conjuncts.push(parsed);
  }
  return conjuncts;
}

export function parseSimplePgSelect(
  sqlText: string,
  params?: readonly unknown[],
): SimplePgSelectAst | null {
  const clean = stripTrailingSemicolon(sqlText);
  if (hasVolatileSqlFunction(clean)) {
    return null;
  }

  const tokens = scanSelectTopLevelKeywords(clean);
  const selectTok = tokens[0];
  const fromTok = tokens.find((tok) => tok.word === "FROM");
  if (
    selectTok?.word !== "SELECT" ||
    !fromTok ||
    tokens.some((tok) => FORBIDDEN_KEYWORDS.has(tok.word))
  ) {
    return null;
  }

  const whereTok = tokens.find(
    (tok) => tok.word === "WHERE" && tok.start > fromTok.start,
  );
  const limitTok = tokens.find(
    (tok) => tok.word === "LIMIT" && tok.start > fromTok.start,
  );

  const fromEnd = whereTok?.start ?? limitTok?.start ?? clean.length;
  const fromResult = parseFromClause(clean.slice(fromTok.end, fromEnd));
  if (!fromResult) {
    return null;
  }
  const projResult = parseProjectionColumns(
    clean.slice(selectTok.end, fromTok.start),
    fromResult.tableAlias,
  );
  const hasLimitOne = parseOptionalLimitOne(clean, limitTok?.end, params);
  const conjuncts = parseOptionalWhereConjuncts(
    clean,
    whereTok?.end,
    limitTok?.start,
    fromResult.tableAlias,
    params?.length,
  );
  if (!projResult || hasLimitOne === null || !conjuncts) {
    return null;
  }

  return {
    tableName: fromResult.tableName,
    tableAlias: fromResult.tableAlias,
    selectAll: projResult.selectAll,
    columns: projResult.columns,
    conjuncts,
    hasLimitOne,
  };
}
