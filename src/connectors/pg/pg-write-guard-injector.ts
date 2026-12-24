import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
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
    let cur = index + 2;
    let depth = 1;
    while (cur < sqlText.length && depth > 0) {
      if (sqlText[cur] === "/" && sqlText[cur + 1] === "*") {
        depth += 1;
        cur += 2;
      } else if (sqlText[cur] === "*" && sqlText[cur + 1] === "/") {
        depth -= 1;
        cur += 2;
      } else {
        cur += 1;
      }
    }
    return cur;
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
  const prev = index > 0 ? (sqlText[index - 1] ?? "") : "";
  if ((ch === "E" || ch === "e") && next === "'" && !/[A-Za-z0-9_]/u.test(prev)) {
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
    const defaultCount = rawRowTuples.filter((tuple) =>
      /^default$/iu.test((tuple[colIdx] ?? "").trim()),
    ).length;
    if (defaultCount === rawRowTuples.length) {
      continue;
    }
    if (defaultCount > 0) {
      throw new UnsupportedCapabilityError(
        "postgresql",
        "guarded multi-row INSERT mixing DEFAULT and explicit values in the same column",
      );
    }
    keptIndices.push(colIdx);
  }

  if (keptIndices.length === 0) {
    const selectAllDefault = rawRowTuples
      .map(() => `SELECT WHERE ${guardPredicateSql}`)
      .join(" UNION ALL ");
    return `${insertTarget} ${selectAllDefault}${tailPart}`;
  }

  const filteredHeader = columnNames
    ? `${insertTarget} (${keptIndices.map((idx) => columnNames[idx] ?? "").join(", ")})`
    : headerPart;

  const selectBranches = rawRowTuples.map((tuple) => {
    const exprs = keptIndices.map((idx) => (tuple[idx] ?? "NULL").trim());
    return `SELECT ${exprs.join(", ")} WHERE ${guardPredicateSql}`;
  });

  return `${filteredHeader} ${selectBranches.join(" UNION ALL ")}${tailPart}`;
}

function injectIntoInsertSelect(
  cleanSql: string,
  selectToken: TopLevelKeywordToken,
  tokens: readonly TopLevelKeywordToken[],
  guardPredicateSql: string,
): string {
  const afterSelectToken = tokens.find((tok, idx) => {
    if (tok.start <= selectToken.start) {
      return false;
    }
    if (tok.word === "RETURNING") {
      return true;
    }
    return tok.word === "ON" && tokens[idx + 1]?.word === "CONFLICT";
  });
  const selectEnd = afterSelectToken ? afterSelectToken.start : cleanSql.length;
  const selectCore = cleanSql.slice(selectToken.start, selectEnd).trim();
  const tailPart = afterSelectToken ? ` ${cleanSql.slice(afterSelectToken.start)}` : "";
  return (
    cleanSql.slice(0, selectToken.start) +
    `SELECT * FROM (${selectCore}) AS "_st_ins_src" WHERE ${guardPredicateSql}${tailPart}`
  );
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
    const valuesIdx = tokens.findIndex((tok) => tok.word === "VALUES");
    const valuesToken = valuesIdx >= 0 ? tokens[valuesIdx] : undefined;
    if (valuesToken) {
      if (valuesIdx > 0 && tokens[valuesIdx - 1]?.word === "DEFAULT") {
        const defaultTok = tokens[valuesIdx - 1];
        const prefix = cleanSql
          .slice(0, defaultTok?.start ?? valuesToken.start)
          .trimEnd();
        const afterValues = cleanSql.slice(valuesToken.end).trim();
        const suffix = afterValues.length > 0 ? ` ${afterValues}` : "";
        return `${prefix} SELECT WHERE ${guardPredicateSql}${suffix}`;
      }
      return injectIntoInsertValues(cleanSql, valuesToken, tokens, guardPredicateSql);
    }
    const selectToken = tokens.find((tok) => tok.word === "SELECT");
    if (selectToken) {
      return injectIntoInsertSelect(cleanSql, selectToken, tokens, guardPredicateSql);
    }
  }

  return cleanSql;
}
