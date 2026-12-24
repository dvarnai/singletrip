import { stripPgCommentsAndLiterals } from "./pg-parameter-rewriter.ts";
import type { PgStatementKind } from "./types/pg-statement-kind.ts";

function classifyStrippedStatement(stripped: string): PgStatementKind {
  const sanitized = stripped.trim();
  const firstWord = /^([A-Za-z]+)/u.exec(sanitized)?.[1]?.toUpperCase() ?? "";

  if (
    firstWord === "BEGIN" ||
    firstWord === "START" ||
    firstWord === "COMMIT" ||
    firstWord === "ROLLBACK" ||
    firstWord === "SAVEPOINT" ||
    firstWord === "RELEASE"
  ) {
    return "transaction-control";
  }

  if (
    firstWord === "INSERT" ||
    firstWord === "UPDATE" ||
    firstWord === "DELETE" ||
    firstWord === "MERGE"
  ) {
    return "write";
  }

  if (firstWord === "WITH") {
    const withoutQuotedIdentifiers = sanitized.replace(/"(?:""|[^"])*"/gu, "ident");
    return /\b(?:INSERT\s+INTO|UPDATE\s+\S+|DELETE\s+FROM|MERGE\s+INTO)\b/iu.test(
      withoutQuotedIdentifiers,
    )
      ? "write"
      : "read";
  }

  return "read";
}

function summarizeStrippedLabel(stripped: string): string {
  const sanitized = stripped.replace(/\s+/gu, " ").trim();
  const tableMatch = /\b(?:from|into|update)\s+"?([A-Za-z0-9_]+)"?/iu.exec(sanitized);
  const verb = sanitized.split(" ", 1)[0]?.toLowerCase() ?? "query";
  return tableMatch?.[1] ? `${verb}:${tableMatch[1]}` : verb;
}

export function classifyPgStatement(sqlText: string): PgStatementKind {
  return classifyStrippedStatement(stripPgCommentsAndLiterals(sqlText));
}

export function summarizePgLabel(sqlText: string): string {
  return summarizeStrippedLabel(stripPgCommentsAndLiterals(sqlText));
}

export function describePgStatement(sqlText: string) {
  const stripped = stripPgCommentsAndLiterals(sqlText);
  return {
    kind: classifyStrippedStatement(stripped),
    label: summarizeStrippedLabel(stripped),
  };
}
