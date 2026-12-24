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

export function stripSqlCommentsAndLiterals(sqlText: string): string {
  const chunks: string[] = [];
  let index = 0;
  while (index < sqlText.length) {
    const token = scanQuotedOrCommentToken(sqlText, index, "inline");
    if (!token) {
      chunks.push(sqlText[index] ?? "");
      index += 1;
      continue;
    }
    if (token.kind === "ident") {
      chunks.push(sqlText.slice(index, token.end));
    } else {
      chunks.push(token.kind === "string" ? " '' " : " ");
    }
    index = token.end;
  }
  return chunks.join("");
}
