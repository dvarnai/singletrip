import { stripSqlCommentsAndLiterals } from "./sql-token.ts";
import type { SqlIntent } from "./types/sql-intent.ts";

const TRANSACTION = new Set([
  "BEGIN",
  "START",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
]);
const WRITE = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "CALL"]);
const READ = new Set(["SELECT", "TABLE", "VALUES"]);

function commandIntent(command: string): SqlIntent {
  if (READ.has(command)) {
    return "read";
  }
  if (WRITE.has(command)) {
    return "write";
  }
  return TRANSACTION.has(command) ? "transaction-control" : "unknown";
}

function matchParentheses(tokens: readonly string[]) {
  const end = new Map<number, number>();
  const stack: number[] = [];
  for (const [i, token] of tokens.entries()) {
    if (token === "(") {
      stack.push(i);
    } else if (token === ")") {
      const start = stack.pop();
      if (start === undefined) {
        return null;
      }
      end.set(start, i + 1);
    }
  }
  return stack.length === 0 ? end : null;
}

// Inspect only statement heads. An UPDATE in a SELECT locking clause, for
// example, does not identify a data-changing statement.
function statementHead(
  tokens: readonly string[],
  after: ReadonlyMap<number, number>,
  pending: number[],
  start: number,
): string {
  let i = start;
  while (tokens[i] === "(") {
    i++;
  }
  if (tokens[i] !== "WITH") {
    return tokens[i] ?? "";
  }
  i++;
  if (tokens[i] === "RECURSIVE") {
    i++;
  }
  while (i < tokens.length) {
    i++; // CTE name, optionally followed by output column names.
    i = after.get(i) ?? i;
    if (tokens[i++] !== "AS") {
      return "";
    }
    if (tokens[i] === "NOT") {
      i++;
    }
    if (tokens[i] === "MATERIALIZED") {
      i++;
    }
    const next = after.get(i);
    if (next === undefined) {
      return "";
    }
    pending.push(i + 1);
    i = next;
    if (tokens[i] !== ",") {
      while (tokens[i] === "(") {
        i++;
      }
      return tokens[i] ?? "";
    }
    i++;
  }
  return "";
}

function inspectWithClause(text: string): {
  command: string;
  intent: SqlIntent;
  modifyingCte: boolean;
} {
  const tokens = text.toUpperCase().match(/[\p{L}_][\p{L}\p{N}_$]*|[(),]/gu) ?? [];
  const after = matchParentheses(tokens);
  if (!after) {
    return { command: "", intent: "unknown", modifyingCte: false };
  }
  const pending = [0];
  let command = "";
  let modifyingCte = false;
  let intent: SqlIntent = "read";
  // Nested WITH clauses add their bodies to the same queue.
  for (const start of pending) {
    const head = statementHead(tokens, after, pending, start);
    if (start === 0) {
      command = head;
    }
    const kind = commandIntent(head);
    if (kind === "write") {
      intent = "write";
      if (start !== 0) {
        modifyingCte = true;
      }
    } else if (kind !== "read") {
      return { command, intent: "unknown", modifyingCte };
    }
  }
  return { command, intent, modifyingCte };
}

/** Callers that also need a label can reuse their existing stripped SQL. */
export function inspectStrippedSql(stripped: string) {
  const trimmed = stripped.trim();
  const first = /^(?:\(\s*)*([A-Za-z]+)\b/u.exec(trimmed)?.[1]?.toUpperCase() ?? "";
  const withClause = first === "WITH";
  const hasSeparator = trimmed.includes(";");
  const text =
    withClause || hasSeparator || WRITE.has(first)
      ? trimmed.replace(/"(?:""|[^"])*"/gu, " _identifier ")
      : trimmed;
  const multiple = hasSeparator && /;\s*[^;\s]/u.test(text);
  const { command, intent, modifyingCte } = withClause
    ? inspectWithClause(text)
    : { command: first, intent: commandIntent(first), modifyingCte: false };
  return {
    command,
    intent: multiple && intent !== "transaction-control" ? ("unknown" as const) : intent,
    withClause,
    modifyingCte,
    multiple,
    hasReturning: WRITE.has(command) && /\bRETURNING\b/iu.test(text),
  };
}

export function classifySqlIntent(sql: string): SqlIntent {
  return inspectStrippedSql(stripSqlCommentsAndLiterals(sql)).intent;
}

// Both arms must be safe to plan. Parentheses are intentionally excluded,
// including function calls, subqueries and locking clauses hidden in a CTE.
export function isPlainBranchRead(sql: string): boolean {
  const stripped = stripSqlCommentsAndLiterals(sql).trim().replace(/;$/u, "");
  const head = /^SELECT\b/iu.exec(stripped);
  if (!head) {
    return false;
  }
  const tail = stripped.slice(head[0].length);
  return !/[();]|\b(?:SELECT|WITH|UNION|EXCEPT|INTERSECT|INSERT|UPDATE|DELETE|MERGE|INTO|FOR|NEXT|CURRENT_\w+|LOCALTIME|LOCALTIMESTAMP|SESSION_USER|USER|SYSTEM_USER)\b/iu.test(
    tail,
  );
}
