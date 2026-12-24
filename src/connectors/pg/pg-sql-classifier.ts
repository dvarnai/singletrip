import { stripPgCommentsAndLiterals } from "./pg-parameter-rewriter.ts";
import type { PgStatementKind } from "./types/pg-statement-kind.ts";

export function classifyPgStatement(sqlText: string): PgStatementKind {
  const sanitized = stripPgCommentsAndLiterals(sqlText).trim();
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

export function summarizePgLabel(sqlText: string): string {
  const sanitized = stripPgCommentsAndLiterals(sqlText).replace(/\s+/gu, " ").trim();
  const tableMatch = /\b(?:from|into|update)\s+"?([A-Za-z0-9_]+)"?/iu.exec(sanitized);
  const verb = sanitized.split(" ")[0]?.toLowerCase() ?? "query";
  return tableMatch?.[1] ? `${verb}:${tableMatch[1]}` : verb;
}
