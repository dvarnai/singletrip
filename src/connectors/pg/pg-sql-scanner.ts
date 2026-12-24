import type { TopLevelKeywordToken } from "./types/top-level-keyword-token.ts";

function readNestedBlockCommentEnd(sqlText: string, start: number): number {
  let cur = start + 2;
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

function readEscapedLiteralEnd(sqlText: string, start: number): number {
  let cur = start + 2;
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

function readDelimitedTokenEnd(sqlText: string, start: number, quote: "'" | '"'): number {
  let cur = start + 1;
  while (cur < sqlText.length) {
    if (sqlText[cur] === quote && sqlText[cur + 1] === quote) {
      cur += 2;
    } else if (sqlText[cur] === quote) {
      return cur + 1;
    } else {
      cur += 1;
    }
  }
  return sqlText.length;
}

export function scanQuotedOrCommentToken(
  sqlText: string,
  index: number,
  escapePrefix: "standalone" | "inline" = "standalone",
): { readonly end: number; readonly kind: "comment" | "string" | "ident" } | null {
  const ch = sqlText[index];
  const next = sqlText[index + 1];

  if (ch === "-" && next === "-") {
    const nl = sqlText.indexOf("\n", index + 2);
    return { end: nl === -1 ? sqlText.length : nl + 1, kind: "comment" };
  }
  if (ch === "/" && next === "*") {
    return { end: readNestedBlockCommentEnd(sqlText, index), kind: "comment" };
  }
  // Parameter rewriting historically accepts E'...' anywhere, while the
  // expression scanners require E to start a new token.
  if (
    (ch === "E" || ch === "e") &&
    next === "'" &&
    (escapePrefix === "inline" || !/[A-Za-z0-9_]/u.test(sqlText[index - 1] ?? ""))
  ) {
    return { end: readEscapedLiteralEnd(sqlText, index), kind: "string" };
  }
  if (ch === "'" || ch === '"') {
    return {
      end: readDelimitedTokenEnd(sqlText, index, ch),
      kind: ch === '"' ? "ident" : "string",
    };
  }
  if (ch === "$") {
    const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(sqlText.slice(index));
    if (tag) {
      const close = sqlText.indexOf(tag[0], index + tag[0].length);
      return {
        end: close === -1 ? sqlText.length : close + tag[0].length,
        kind: "string",
      };
    }
  }
  return null;
}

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
