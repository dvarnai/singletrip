import type { CompiledQueryPayload } from "./types/compiled-query-payload.ts";
import type { QuerySource } from "./types/query-source.ts";

export function normalizeQuerySource(source: QuerySource): CompiledQueryPayload {
  if ("sql" in source && typeof source.sql === "string") {
    return {
      sql: source.sql,
      params: source.params,
    };
  }
  if ("toSQL" in source && typeof source.toSQL === "function") {
    const built = source.toSQL();
    return {
      sql: built.sql,
      params: built.params,
    };
  }
  if ("compile" in source && typeof source.compile === "function") {
    const compiled = source.compile();
    return {
      sql: compiled.sql,
      params: compiled.parameters,
    };
  }
  throw new Error(
    "Unsupported query source: expected { sql, params }, a .toSQL() builder (e.g. Drizzle), or a .compile() builder (e.g. Kysely).",
  );
}
