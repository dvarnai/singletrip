import { inspectStrippedSql } from "../../core/sql-intent.ts";
import { stripPgCommentsAndLiterals } from "./pg-parameter-rewriter.ts";
import type { PgStatementKind } from "./types/pg-statement-kind.ts";

function statementKind(info: ReturnType<typeof inspectStrippedSql>): PgStatementKind {
  // Keep the historical read fallback for utility commands. An unrecognized
  // WITH clause or a batch of statements cannot safely enter the read path.
  return info.intent === "unknown"
    ? info.withClause || info.multiple
      ? "write"
      : "read"
    : info.intent;
}

function summarizeStrippedLabel(stripped: string): string {
  const sanitized = stripped.replace(/\s+/gu, " ").trim();
  const tableMatch = /\b(?:from|into|update)\s+"?([A-Za-z0-9_]+)"?/iu.exec(sanitized);
  const verb = sanitized.split(" ", 1)[0]?.toLowerCase() ?? "query";
  return tableMatch?.[1] ? `${verb}:${tableMatch[1]}` : verb;
}

export function classifyPgStatement(sqlText: string): PgStatementKind {
  return statementKind(inspectStrippedSql(stripPgCommentsAndLiterals(sqlText)));
}

export function summarizePgLabel(sqlText: string): string {
  return summarizeStrippedLabel(stripPgCommentsAndLiterals(sqlText));
}

export function describePgStatement(sqlText: string) {
  const stripped = stripPgCommentsAndLiterals(sqlText);
  const info = inspectStrippedSql(stripped);
  const standalone = info.command === "MERGE" || info.command === "CALL";
  return {
    kind: statementKind(info),
    command: info.command,
    // Utility commands and SELECT INTO can modify the database even though
    // they use the historical read fallback on an unguarded session.
    unsafeWithGuards:
      info.intent === "unknown" ||
      (info.intent === "read" &&
        /\bINTO\b/iu.test(stripped.replace(/"(?:""|[^"])*"/gu, ""))),
    unsupported: info.multiple || (info.withClause && info.intent === "unknown"),
    requiresTopLevel: info.modifyingCte || standalone,
    topLevel: info.intent === "write" && (info.withClause || standalone),
    hasReturning: info.hasReturning,
    label: summarizeStrippedLabel(stripped),
  };
}
