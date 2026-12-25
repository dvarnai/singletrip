import type { MutationPlanSpec } from "../../core/types/mutation-plan-spec.ts";
import { assertPgBatchShape } from "./pg-batch-write.ts";
import { guardPgDirectWrites } from "./pg-guarded-write.ts";
import { addPgParameters } from "./pg-independent-writes.ts";
import { assertPgAutomaticSelect, assertPgGuardCount } from "./pg-guarded-reads.ts";

export const PG_GUARD_PREDICATE = '(SELECT "all_passed" FROM "_st_guard_summary")';

// SQL identifiers can contain quotes, backslashes and dollar signs. The
// privilege checks use their exact names as text outside the bind rewriter.
function nameLiteral(name: string): string {
  return "E'" + name.replaceAll("\\", "\\\\").replaceAll("'", "''") + "'";
}

/** Used before budget consumption and by the public plan compiler. A direct
 * driver descriptor's buildGuardedQuery cannot be trusted to enforce guards. */
export function preparePgGuardedWrites(plan: MutationPlanSpec) {
  assertPgGuardCount(plan.guards.length);
  assertPgBatchShape(plan);
  // INSERT ... SELECT omits DEFAULT columns. PostgreSQL will no longer
  // check their INSERT privileges itself. Gate the entire group on them.
  const privileges = new Set<string>();
  const writes = guardPgDirectWrites(
    plan.steps,
    PG_GUARD_PREDICATE,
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
    assertPgAutomaticSelect(guard.query, "guarded-write");
  }
  return { writes, privileges: [...privileges].join(" AND ") };
}
