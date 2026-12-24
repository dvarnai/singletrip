import { stripTrailingSemicolon } from "./pg-parameter-rewriter.ts";
import type { TopLevelKeywordToken } from "./types/top-level-keyword-token.ts";

function skipEscapedSingleQuote(sqlText: string, startAfterQuote: number): number {
  let cur = startAfterQuote;
  while (cur < sqlText.length) {
    if (sqlText[cur] === "\\") {
      cur += 2;
    } else if (sqlText[cur] === "'" && sqlText[cur + 1] === "'") {
      cur += 2;
    } else if (sqlText[cur] === "'") {
      return cur + 1;
    } else {
      cur += 1;
    }
  }
  return sqlText.length;
}

function skipRepeatedDelimiterQuote(
  sqlText: string,
  startAfterQuote: number,
  delimiter: "'" | '"',
): number {
  let cur = startAfterQuote;
  while (cur < sqlText.length) {
    if (sqlText[cur] === delimiter && sqlText[cur + 1] === delimiter) {
      cur += 2;
    } else if (sqlText[cur] === delimiter) {
      return cur + 1;
    } else {
      cur += 1;
    }
  }
  return sqlText.length;
}

function skipCommentOrDollarBlock(sqlText: string, index: number): number {
  const ch = sqlText[index];
  const next = sqlText[index + 1];
  if (ch === "-" && next === "-") {
    const nl = sqlText.indexOf("\n", index + 2);
    return nl === -1 ? sqlText.length : nl + 1;
  }
  if (ch === "/" && next === "*") {
    const close = sqlText.indexOf("*/", index + 2);
    return close === -1 ? sqlText.length : close + 2;
  }
  if (ch === "$") {
    const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(sqlText.slice(index));
    if (tagMatch) {
      const close = sqlText.indexOf(tagMatch[0], index + tagMatch[0].length);
      return close === -1 ? sqlText.length : close + tagMatch[0].length;
    }
  }
  return index;
}

export function skipPgLiteralOrComment(sqlText: string, index: number): number {
  const ch = sqlText[index];
  const next = sqlText[index + 1];
  if ((ch === "E" || ch === "e") && next === "'") {
    return skipEscapedSingleQuote(sqlText, index + 2);
  }
  if (ch === "'") {
    return skipRepeatedDelimiterQuote(sqlText, index + 1, "'");
  }
  if (ch === '"') {
    return skipRepeatedDelimiterQuote(sqlText, index + 1, '"');
  }
  return skipCommentOrDollarBlock(sqlText, index);
}

function scanTopLevelKeywords(sqlText: string): readonly TopLevelKeywordToken[] {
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

function splitTopLevelItems(segment: string): readonly string[] {
  const items: string[] = [];
  let depth = 0;
  let itemStart = 0;
  let index = 0;

  while (index < segment.length) {
    const jumped = skipPgLiteralOrComment(segment, index);
    if (jumped > index) {
      index = jumped;
      continue;
    }
    const ch = segment[index];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      items.push(segment.slice(itemStart, index).trim());
      itemStart = index + 1;
    }
    index += 1;
  }

  const tail = segment.slice(itemStart).trim();
  if (tail.length > 0) {
    items.push(tail);
  }
  return items;
}

function unwrapParens(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function injectIntoUpdateOrDelete(
  cleanSql: string,
  tokens: readonly TopLevelKeywordToken[],
  guardPredicateSql: string,
): string {
  const whereToken = tokens.find((tok) => tok.word === "WHERE");
  const returningToken = tokens.find((tok) => tok.word === "RETURNING");

  if (whereToken) {
    const condStart = whereToken.end;
    const condEnd = returningToken ? returningToken.start : cleanSql.length;
    const existingCond = cleanSql.slice(condStart, condEnd).trim();
    const prefix = cleanSql.slice(0, whereToken.start);
    const suffix = returningToken ? ` ${cleanSql.slice(returningToken.start)}` : "";
    return `${prefix}WHERE (${existingCond}) AND ${guardPredicateSql}${suffix}`;
  }

  if (returningToken) {
    const prefix = cleanSql.slice(0, returningToken.start).trimEnd();
    const suffix = cleanSql.slice(returningToken.start);
    return `${prefix} WHERE ${guardPredicateSql} ${suffix}`;
  }

  return `${cleanSql} WHERE ${guardPredicateSql}`;
}

function injectIntoInsertValues(
  cleanSql: string,
  valuesToken: TopLevelKeywordToken,
  tokens: readonly TopLevelKeywordToken[],
  guardPredicateSql: string,
): string {
  const afterValuesToken = tokens.find(
    (tok) =>
      tok.start > valuesToken.start && (tok.word === "ON" || tok.word === "RETURNING"),
  );
  const valuesEnd = afterValuesToken ? afterValuesToken.start : cleanSql.length;
  const headerPart = cleanSql.slice(0, valuesToken.start).trimEnd();
  const valuesSegment = cleanSql.slice(valuesToken.end, valuesEnd).trim();
  const tailPart = afterValuesToken ? ` ${cleanSql.slice(afterValuesToken.start)}` : "";

  const rawRowTuples = splitTopLevelItems(valuesSegment).map((tuple) =>
    splitTopLevelItems(unwrapParens(tuple)),
  );
  if (rawRowTuples.length === 0) {
    return cleanSql;
  }

  let insertTarget = headerPart;
  let columnNames: readonly string[] | undefined;
  const lastParenClose = headerPart.lastIndexOf(")");
  if (lastParenClose === headerPart.length - 1) {
    let depth = 0;
    for (let idx = lastParenClose; idx >= 0; idx -= 1) {
      if (headerPart[idx] === ")") {
        depth += 1;
      } else if (headerPart[idx] === "(") {
        depth -= 1;
        if (depth === 0) {
          insertTarget = headerPart.slice(0, idx).trimEnd();
          columnNames = splitTopLevelItems(headerPart.slice(idx + 1, lastParenClose));
          break;
        }
      }
    }
  }

  const firstTuple = rawRowTuples[0] ?? [];
  const keptIndices: number[] = [];
  for (let colIdx = 0; colIdx < firstTuple.length; colIdx += 1) {
    const allDefault = rawRowTuples.every((tuple) =>
      /^default$/iu.test((tuple[colIdx] ?? "").trim()),
    );
    if (!allDefault) {
      keptIndices.push(colIdx);
    }
  }

  const effectiveIndices = keptIndices.length > 0 ? keptIndices : [0];
  const filteredHeader = columnNames
    ? `${insertTarget} (${effectiveIndices.map((idx) => columnNames[idx] ?? "").join(", ")})`
    : headerPart;

  const selectBranches = rawRowTuples.map((tuple) => {
    const exprs = effectiveIndices.map((idx) => {
      const cell = (tuple[idx] ?? "NULL").trim();
      return /^default$/iu.test(cell) ? "NULL" : cell;
    });
    return `SELECT ${exprs.join(", ")} WHERE ${guardPredicateSql}`;
  });

  return `${filteredHeader} ${selectBranches.join(" UNION ALL ")}${tailPart}`;
}

export function injectPgWriteGuardPredicate(
  sqlText: string,
  guardPredicateSql: string,
): string {
  const cleanSql = stripTrailingSemicolon(sqlText);
  const tokens = scanTopLevelKeywords(cleanSql);
  const firstVerb = tokens[0]?.word;

  if (firstVerb === "UPDATE" || firstVerb === "DELETE") {
    return injectIntoUpdateOrDelete(cleanSql, tokens, guardPredicateSql);
  }

  if (firstVerb === "INSERT") {
    const valuesToken = tokens.find((tok) => tok.word === "VALUES");
    if (valuesToken) {
      return injectIntoInsertValues(cleanSql, valuesToken, tokens, guardPredicateSql);
    }
    const selectToken = tokens.find((tok) => tok.word === "SELECT");
    if (selectToken) {
      const subSql = cleanSql.slice(selectToken.start);
      const subTokens = scanTopLevelKeywords(subSql);
      const gatedSelect = injectIntoUpdateOrDelete(subSql, subTokens, guardPredicateSql);
      return `${cleanSql.slice(0, selectToken.start)}${gatedSelect}`;
    }
  }

  return cleanSql;
}
