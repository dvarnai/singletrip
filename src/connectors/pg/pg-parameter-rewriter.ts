export function stripTrailingSemicolon(sqlText: string): string {
  return sqlText
    .trim()
    .replace(/(?:;\s*)+$/u, "")
    .trim();
}

function readSingleQuoted(sqlText: string, start: number, escaped: boolean): number {
  let index = start + 1;
  while (index < sqlText.length) {
    const ch = sqlText[index];
    if (escaped && ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "'") {
      if (sqlText[index + 1] === "'") {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return sqlText.length;
}

function readDoubleQuoted(sqlText: string, start: number): number {
  let index = start + 1;
  while (index < sqlText.length) {
    if (sqlText[index] === '"') {
      if (sqlText[index + 1] === '"') {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return sqlText.length;
}

function readLineComment(sqlText: string, start: number): number {
  const newline = sqlText.indexOf("\n", start + 2);
  return newline === -1 ? sqlText.length : newline + 1;
}

function readBlockComment(sqlText: string, start: number): number {
  let index = start + 2;
  let depth = 1;
  while (index < sqlText.length && depth > 0) {
    if (sqlText[index] === "/" && sqlText[index + 1] === "*") {
      depth += 1;
      index += 2;
    } else if (sqlText[index] === "*" && sqlText[index + 1] === "/") {
      depth -= 1;
      index += 2;
    } else {
      index += 1;
    }
  }
  return index;
}

function matchDollarTag(sqlText: string, start: number): string | null {
  const rest = sqlText.slice(start);
  const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(rest);
  return match ? match[0] : null;
}

export function stripPgCommentsAndLiterals(sqlText: string): string {
  const chunks: string[] = [];
  let index = 0;

  while (index < sqlText.length) {
    const ch = sqlText[index];
    const next = sqlText[index + 1];

    if ((ch === "E" || ch === "e") && next === "'") {
      index = readSingleQuoted(sqlText, index + 1, true);
      chunks.push(" '' ");
    } else if (ch === "'") {
      index = readSingleQuoted(sqlText, index, false);
      chunks.push(" '' ");
    } else if (ch === '"') {
      const end = readDoubleQuoted(sqlText, index);
      chunks.push(sqlText.slice(index, end));
      index = end;
    } else if (ch === "-" && next === "-") {
      index = readLineComment(sqlText, index);
      chunks.push(" ");
    } else if (ch === "/" && next === "*") {
      index = readBlockComment(sqlText, index);
      chunks.push(" ");
    } else if (ch === "$") {
      const tag = matchDollarTag(sqlText, index);
      if (tag) {
        const closing = sqlText.indexOf(tag, index + tag.length);
        index = closing === -1 ? sqlText.length : closing + tag.length;
        chunks.push(" '' ");
      } else {
        chunks.push("$");
        index += 1;
      }
    } else {
      chunks.push(ch ?? "");
      index += 1;
    }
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
    const ch = sqlText[index];
    const next = sqlText[index + 1];

    if ((ch === "E" || ch === "e") && next === "'") {
      const end = readSingleQuoted(sqlText, index + 1, true);
      chunks.push(sqlText.slice(index, end));
      index = end;
    } else if (ch === "'") {
      const end = readSingleQuoted(sqlText, index, false);
      chunks.push(sqlText.slice(index, end));
      index = end;
    } else if (ch === '"') {
      const end = readDoubleQuoted(sqlText, index);
      chunks.push(sqlText.slice(index, end));
      index = end;
    } else if (ch === "-" && next === "-") {
      const end = readLineComment(sqlText, index);
      chunks.push(sqlText.slice(index, end));
      index = end;
    } else if (ch === "/" && next === "*") {
      const end = readBlockComment(sqlText, index);
      chunks.push(sqlText.slice(index, end));
      index = end;
    } else if (ch === "$") {
      const paramMatch = /^\$(\d+)\b/u.exec(sqlText.slice(index));
      if (paramMatch?.[1]) {
        const shifted = Number(paramMatch[1]) + offset;
        chunks.push(`$${String(shifted)}`);
        index += paramMatch[0].length;
      } else {
        const tag = matchDollarTag(sqlText, index);
        if (tag) {
          const closing = sqlText.indexOf(tag, index + tag.length);
          const end = closing === -1 ? sqlText.length : closing + tag.length;
          chunks.push(sqlText.slice(index, end));
          index = end;
        } else {
          chunks.push("$");
          index += 1;
        }
      }
    } else {
      chunks.push(ch ?? "");
      index += 1;
    }
  }

  return chunks.join("");
}
