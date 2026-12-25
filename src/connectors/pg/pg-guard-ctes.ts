import type { MutationGuardSpec } from "../../core/types/mutation-guard-spec.ts";
import { PG_GUARD_PREDICATE } from "./pg-automatic-guards.ts";
import { offsetPgParameters, stripTrailingSemicolon } from "./pg-parameter-rewriter.ts";

/** Both read and mutation envelopes put the summary and ordered guard flags
 * before the result cells. Each check depends on the preceding guard. */
export function appendPgGuards(
  guards: readonly MutationGuardSpec[],
  ctes: string[],
  params: unknown[],
  privileges?: string,
): string {
  if (!guards.length) {
    return `true AS "ok", '[]'::json AS "guards"`;
  }
  const flags: string[] = [];
  for (const [index, guard] of guards.entries()) {
    const sql = offsetPgParameters(
      stripTrailingSemicolon(guard.query.sql),
      params.length,
    );
    params.push(...guard.query.params);
    const name = `"_st_g${String(index)}"`;
    const previous = `"_st_g${String(index - 1)}"`;
    const check =
      index === 0
        ? `EXISTS(${sql}) AS "ok"`
        : `CASE WHEN ${previous}."ok" THEN EXISTS(${sql}) ELSE false END AS "ok" FROM ${previous}`;
    ctes.push(`${name} AS (SELECT ${check})`);
    flags.push(`(SELECT "ok" FROM ${name})`);
  }
  // A null summary distinguishes a missing INSERT privilege from a false
  // context guard. Both block the write and every data projection.
  const gate = privileges
    ? `CASE WHEN "ok" THEN NULLIF(${privileges}, false) ELSE false END`
    : '"ok"';
  const last = `"_st_g${String(guards.length - 1)}"`;
  ctes.push(`"_st_guard_summary" AS (SELECT ${gate} AS "all_passed" FROM ${last})`);
  return `${PG_GUARD_PREDICATE} AS "ok", json_build_array(${flags.join(", ")}) AS "guards"`;
}

export function firstFailedGuard(guards: readonly MutationGuardSpec[], cell: unknown) {
  const raw: unknown = typeof cell === "string" ? JSON.parse(cell) : cell;
  const flags = Array.isArray(raw) ? (raw as readonly unknown[]) : [];
  return guards.find((_, index) => flags[index] !== true);
}
