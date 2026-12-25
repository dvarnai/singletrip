import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { MutationPlanSpec } from "../../core/types/mutation-plan-spec.ts";
import { assertPgBatchShape } from "./pg-batch-write.ts";
import { guardPgDirectWrites } from "./pg-guarded-write.ts";
import { addPgParameters } from "./pg-independent-writes.ts";
import { PgWriteTokens } from "./pg-write-tokens.ts";

export const PG_MUTATION_GUARD = '(SELECT "all_passed" FROM "_st_guard_summary")';

const forbidden = new Set([
  "with",
  "into",
  "insert",
  "update",
  "delete",
  "merge",
  "call",
  "for",
  "lock",
]);

function invalidGuard(): never {
  throw new UnsupportedCapabilityError(
    "postgresql",
    "automatic context guards require a single non-locking SELECT without reserved _st_ identifiers",
  );
}

// Guards are trusted application queries. Permit joins, EXISTS and expressions
// while keeping each SELECT inside its own EXISTS and its own parameter range.
// The shared lexer consumes quoted values atomically and verifies every bind.
function assertGuardQuery(query: CompiledQueryPayload): void {
  const tokens = new PgWriteTokens(query);
  if (!tokens.take("select") || !tokens.current || tokens.current === ";") {
    invalidGuard();
  }
  let depth = 0;
  while (tokens.current && tokens.current !== ";") {
    const token = tokens.current;
    if (forbidden.has(token) || /^"?_st_/iu.test(token)) {
      invalidGuard();
    }
    if (token === "(") {
      depth++;
    } else if (token === ")") {
      depth--;
      if (depth < 0) {
        invalidGuard();
      }
    }
    tokens.take(token);
  }
  if (depth !== 0) {
    invalidGuard();
  }
  tokens.finish();
}

// SQL identifiers can contain quotes, backslashes and dollar signs. The
// privilege checks use their exact names as text outside the bind rewriter.
function nameLiteral(name: string): string {
  return "E'" + name.replaceAll("\\", "\\\\").replaceAll("'", "''") + "'";
}

/** Used before budget consumption and by the public plan compiler. A direct
 * driver descriptor's buildGuardedQuery cannot be trusted to enforce guards. */
export function preparePgGuardedWrites(plan: MutationPlanSpec) {
  // The result envelope passes one argument per guard to json_build_array.
  if (!plan.guards.length || plan.guards.length > 100) {
    throw new UnsupportedCapabilityError(
      "postgresql",
      "automatic guarded writes require between 1 and 100 guards",
    );
  }
  assertPgBatchShape(plan);
  // INSERT ... SELECT omits DEFAULT columns. PostgreSQL will no longer
  // check their INSERT privileges itself. Gate the entire group on them.
  const privileges = new Set<string>();
  const writes = guardPgDirectWrites(
    plan.steps,
    PG_MUTATION_GUARD,
    (relation, columns) => {
      const target = nameLiteral(relation) + "::pg_catalog.regclass";
      for (const column of columns) {
        privileges.add(
          "pg_catalog.has_column_privilege(" +
            target +
            ", " +
            nameLiteral(column) +
            ", 'INSERT')",
        );
      }
    },
  );
  // The SQL validators already checked the write and read bind lists. Count
  // those parameters once more to enforce the wire limit across all guards.
  let total = writes.reduce((count, write) => count + write.params.length, 0);
  for (const read of plan.snapshotReads ?? []) {
    total += read.payload.params.length;
  }
  for (const guard of plan.guards) {
    total = addPgParameters(total, guard.query.params);
    assertGuardQuery(guard.query);
  }
  return { writes, privileges: [...privileges].join(" AND ") };
}
