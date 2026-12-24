import { scanQuotedOrCommentToken } from "./pg-sql-scanner.ts";

export function stripTrailingSemicolon(sqlText: string): string {
  return sqlText
    .trim()
    .replace(/(?:;\s*)+$/u, "")
    .trim();
}

export function stripPgCommentsAndLiterals(sqlText: string): string {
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

export function offsetPgParameters(sqlText: string, offset: number): string {
  if (offset === 0) {
    return sqlText;
  }
  const chunks: string[] = [];
  let index = 0;
  while (index < sqlText.length) {
    const token = scanQuotedOrCommentToken(sqlText, index, "inline");
    if (token) {
      chunks.push(sqlText.slice(index, token.end));
      index = token.end;
      continue;
    }
    const param =
      sqlText[index] === "$" ? /^\$(\d+)\b/u.exec(sqlText.slice(index)) : null;
    if (param?.[1]) {
      chunks.push(`$${String(Number(param[1]) + offset)}`);
      index += param[0].length;
    } else {
      chunks.push(sqlText[index] ?? "");
      index += 1;
    }
  }
  return chunks.join("");
}
