import { scanQuotedOrCommentToken } from "../../core/sql-token.ts";
import type { TopLevelKeywordToken } from "./types/top-level-keyword-token.ts";

export { scanQuotedOrCommentToken };

export function skipPgLiteralOrComment(sqlText: string, index: number): number {
  return scanQuotedOrCommentToken(sqlText, index)?.end ?? index;
}

export function scanTopLevelKeywords(sqlText: string): readonly TopLevelKeywordToken[] {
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

export function splitTopLevelItems(segment: string): readonly string[] {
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
