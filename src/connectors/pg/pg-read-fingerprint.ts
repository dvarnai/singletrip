import {
  buildReadFingerprint,
  computeReadItemDedupKey as computeDialectReadKey,
  deduplicatePendingReads as groupDialectReads,
} from "../../core/batch-read-deduplicator.ts";
import type { DatabaseConnector } from "../../core/interfaces/database-connector.ts";
import type { PendingReadEntry } from "../../core/types/pending-read-entry.ts";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import { scanQuotedOrCommentToken } from "./pg-sql-scanner.ts";

const VOLATILE_SQL_PATTERN =
  /\b(?:random|gen_random_uuid|uuid_generate_v[1-7]|nextval|setval|currval|lastval|clock_timestamp|timeofday|txid_current|pg_current_xact_id|pg_sleep|pg_advisory_lock|pg_advisory_xact_lock|pg_try_advisory_lock|pg_try_advisory_xact_lock|pg_advisory_unlock|pg_advisory_unlock_all|pg_notify|set_config|dblink|lo_creat|lo_unlink|lo_import|lo_export)\s*\(/iu;

function stripLiteralsAndCommentsForVolatilityCheck(sqlText: string): string {
  const chunks: string[] = [];
  let index = 0;
  while (index < sqlText.length) {
    const token = scanQuotedOrCommentToken(sqlText, index);
    if (token) {
      // Recognize a quoted function name as one word. Punctuation inside
      // a quoted identifier (such as a column named "random()") is inert.
      const name = token.kind === "ident" ? sqlText.slice(index + 1, token.end - 1) : "";
      chunks.push(/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(name) ? " " + name + " " : " ");
      index = token.end;
      continue;
    }
    chunks.push(sqlText[index] ?? "");
    index += 1;
  }
  return chunks.join("");
}

export function hasVolatileSqlFunction(sqlText: string): boolean {
  // Every pattern requires a call, and stripping literals cannot introduce '('.
  return (
    sqlText.includes("(") &&
    VOLATILE_SQL_PATTERN.test(stripLiteralsAndCommentsForVolatilityCheck(sqlText))
  );
}

export function normalizeSqlForFingerprint(sqlText: string): string {
  const chunks: string[] = [];
  let index = 0;
  let prevWasSpace = true;

  while (index < sqlText.length) {
    const token = scanQuotedOrCommentToken(sqlText, index);
    if (token) {
      if (token.kind === "comment") {
        if (!prevWasSpace) {
          chunks.push(" ");
          prevWasSpace = true;
        }
      } else {
        chunks.push(sqlText.slice(index, token.end));
        prevWasSpace = false;
      }
      index = token.end;
      continue;
    }

    const ch = sqlText[index] ?? "";
    if (/\s/u.test(ch)) {
      if (!prevWasSpace) {
        chunks.push(" ");
        prevWasSpace = true;
      }
      index += 1;
      continue;
    }

    chunks.push(ch);
    prevWasSpace = false;
    index += 1;
  }

  return chunks
    .join("")
    .trim()
    .replace(/(?:;\s*)+$/u, "")
    .trim();
}

export function fingerprintPgReadSql(sqlText: string): string | null {
  return hasVolatileSqlFunction(sqlText) ? null : normalizeSqlForFingerprint(sqlText);
}

// The root entrypoint historically exposed these helpers with PostgreSQL
// semantics. Keep them driver-free while custom connectors supply their own policy.
export function buildQueryFingerprint(
  sqlText: string,
  params: readonly unknown[],
  resultMode: "array" | "object" | undefined,
  castModes: readonly ("json" | "text")[] | undefined,
  hasCustomTypes = false,
): string | null {
  return buildReadFingerprint(
    fingerprintPgReadSql(sqlText),
    params,
    resultMode,
    castModes,
    hasCustomTypes,
  );
}

function pgReadPolicy(canonicalize?: DatabaseConnector["canonicalizeRead"]) {
  return {
    fingerprintReadSql: fingerprintPgReadSql,
    ...(canonicalize ? { canonicalizeRead: canonicalize } : {}),
  };
}

export function computeReadItemDedupKey(
  item: ReadBatchItem,
  canonicalize?: DatabaseConnector["canonicalizeRead"],
) {
  return computeDialectReadKey(item, pgReadPolicy(canonicalize));
}

export function deduplicatePendingReads(
  batch: readonly PendingReadEntry[],
  enabled: boolean,
  canonicalize?: DatabaseConnector["canonicalizeRead"],
) {
  return groupDialectReads(batch, enabled, pgReadPolicy(canonicalize));
}
