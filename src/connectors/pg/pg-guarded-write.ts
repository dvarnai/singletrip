import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import { ident, table } from "./pg-helper-options.ts";
import { parseGuardedWrite, parseGuardedWrites } from "./pg-independent-writes.ts";

// The parser has already validated each scalar. Only these expressions start
// with unknown type in PostgreSQL. Mixing a typed expression into VALUES can
// change the common type and coerce other rows before target assignment.
function untyped(field: string | null): boolean {
  return (
    field === null ||
    field.startsWith("'") ||
    field.toLowerCase() === "null" ||
    /^\$[1-9][0-9]*$/u.test(field)
  );
}

function insertColumns(
  values: NonNullable<ReturnType<typeof parseGuardedWrite>["insert"]>,
) {
  const first = values.rows[0];
  if (!first) {
    throw new UnsupportedCapabilityError("postgresql", "guarded INSERT without rows");
  }
  const columns: string[] = [];
  const defaults: string[] = [];
  for (const [i, name] of [...values.columns].entries()) {
    const omitted = first[i] === null;
    if (values.rows.some((row) => (row[i] === null) !== omitted)) {
      throw new UnsupportedCapabilityError(
        "postgresql",
        "guarded INSERT mixing DEFAULT and explicit values in one column",
      );
    }
    if (omitted) {
      defaults.push(name);
    } else {
      columns.push(ident(name));
    }
  }
  if (values.rows.length > 1 && !values.rows.every((row) => row.every(untyped))) {
    throw new UnsupportedCapabilityError(
      "postgresql",
      "typed expressions in guarded multi-row INSERT. Use bare parameters, string literals, NULL or DEFAULT",
    );
  }
  return { columns, defaults };
}

function guardedInsert(
  relation: string,
  values: NonNullable<ReturnType<typeof parseGuardedWrite>["insert"]>,
  predicate: string,
  onDefaults: Parameters<typeof guardPgDirectWrites>[2],
): string {
  const { columns, defaults } = insertColumns(values);
  const rows = values.rows.map((row) => row.filter((field) => field !== null).join(", "));
  const header = "INSERT INTO " + relation;
  const marker = (name: string) => "(NULL::" + relation + ")." + name;
  // DEFAULT cannot appear in a SELECT projection. Let PostgreSQL resolve
  // even omitted field names at parse time, without scanning the target.
  const check = defaults.length
    ? " AND EXISTS (SELECT " + defaults.map(ident).map(marker).join(", ") + ")"
    : "";
  if (defaults.length) {
    onDefaults?.(relation, defaults);
  }
  const guard = "(" + predicate + ")" + check;
  if (columns.length === 0) {
    // A zero-column SELECT supplies one default row per admitted tuple.
    const emptyRows = rows.map(() => "(1)").join(", ");
    return (
      header + " SELECT FROM (VALUES " + emptyRows + ') AS "_st_values" WHERE ' + guard
    );
  }
  const target = header + " (" + columns.join(", ") + ") SELECT ";
  if (rows.length === 1) {
    return target + rows.join("") + " WHERE " + guard;
  }

  // A standalone VALUES expression resolves all-unknown inputs to text.
  // Supply target field types from the table's composite type, without
  // reading table data. The FALSE tuple must never reach the INSERT.
  const markers = columns.map(marker);
  const tuples = [
    "(FALSE, " + markers.join(", ") + ")",
    ...rows.map((row) => "(TRUE, " + row + ")"),
  ];
  const projection = columns.map((_, i) => '"_st_values".column' + String(i + 2));
  return (
    target +
    projection.join(", ") +
    " FROM (VALUES " +
    tuples.join(", ") +
    ') AS "_st_values" WHERE "_st_values".column1 AND ' +
    guard
  );
}

/** The predicate comes from the envelope compiler, never from the direct SQL.
 * Parse and rewrite the same text, retaining the original parameter positions. */
function renderGuardedWrite(
  parsed: ReturnType<typeof parseGuardedWrite>,
  predicate: string,
  onDefaults?: Parameters<typeof guardPgDirectWrites>[2],
): CompiledQueryPayload {
  if (!predicate.trim()) {
    throw new UnsupportedCapabilityError("postgresql", "empty direct write guard");
  }
  const { sql, params, target, insert, conditionStart, tail, end } = parsed;
  const suffix = tail < end ? " " + sql.slice(tail, end).trimEnd() : "";
  if (insert) {
    const relation = table(target.schema ? target : { table: target.table });
    return {
      sql: guardedInsert(relation, insert, predicate, onDefaults) + suffix,
      params,
    };
  }
  const prefix = sql.slice(0, conditionStart).trimEnd();
  const condition = sql.slice(conditionStart, tail).trimEnd();
  return {
    sql: prefix + " (" + condition + ") AND (" + predicate + ")" + suffix,
    params,
  };
}

export function guardPgDirectWrite(
  step: MutationStepSpec,
  predicate: string,
): CompiledQueryPayload {
  return renderGuardedWrite(parseGuardedWrite(step), predicate);
}

export function guardPgDirectWrites(
  steps: readonly MutationStepSpec[],
  predicate: string,
  onDefaults?: (relation: string, columns: readonly string[]) => void,
): readonly CompiledQueryPayload[] {
  return parseGuardedWrites(steps).map((parsed) =>
    renderGuardedWrite(parsed, predicate, onDefaults),
  );
}
