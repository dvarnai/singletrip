import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import { offsetPgParameters } from "./pg-parameter-rewriter.ts";
import type { PgRawSqlToken } from "./types/pg-raw-sql-token.ts";

function isCompiledFragment(value: unknown): value is CompiledQueryPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "sql" in value &&
    typeof (value as { readonly sql: unknown }).sql === "string" &&
    "params" in value &&
    Array.isArray((value as { readonly params: unknown }).params)
  );
}

function isRawToken(value: unknown): value is PgRawSqlToken {
  return (
    typeof value === "object" &&
    value !== null &&
    "__pgRawSql" in value &&
    typeof (value as { readonly __pgRawSql: unknown }).__pgRawSql === "string"
  );
}

export function pgSql(
  strings: TemplateStringsArray,
  ...interpolations: readonly unknown[]
): CompiledQueryPayload {
  const chunks: string[] = [];
  const params: unknown[] = [];

  for (const [index, literal] of strings.entries()) {
    chunks.push(literal);
    if (index >= interpolations.length) {
      continue;
    }
    const value = interpolations[index];
    if (isRawToken(value)) {
      chunks.push(value.__pgRawSql);
    } else if (isCompiledFragment(value)) {
      chunks.push(offsetPgParameters(value.sql, params.length));
      params.push(...value.params);
    } else {
      params.push(value);
      chunks.push(`$${String(params.length)}`);
    }
  }

  return {
    sql: chunks.join(""),
    params,
  };
}

pgSql.raw = (trustedSqlFragment: string): PgRawSqlToken => ({
  __pgRawSql: trustedSqlFragment,
});
