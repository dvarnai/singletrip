import { isCteColumnToken } from "../../core/symbolic-cte-proxy.ts";
import type { CompositeForeignKeyMetadata } from "../../core/types/composite-foreign-key-metadata.ts";
import type { FuseStepEntry } from "../../core/types/fuse-step-entry.ts";
import type { TableOptimizerMetadata } from "../../core/types/table-optimizer-metadata.ts";
import { quotePgIdent, resolveStepSqlColumn } from "./pg-fuse-guard-compiler.ts";
import { parseOptimizablePgSelect } from "./pg-simple-select-parser.ts";
import { scanTopLevelKeywords } from "./pg-sql-scanner.ts";
import type { SimplePgSelectAst } from "./types/simple-pg-select-ast.ts";

// MATCH SIMPLE permits a child row to bypass the entire constraint if even
// one component is NULL. All components must participate in the enforced FK.
function isMandatory(fk: CompositeForeignKeyMetadata, child: TableOptimizerMetadata) {
  return (
    fk.columns.length >= 2 &&
    fk.columns.length === fk.referencedColumns.length &&
    new Set(fk.columns).size === fk.columns.length &&
    new Set(fk.referencedColumns).size === fk.columns.length &&
    fk.columns.every(
      (column) =>
        child.primaryKey.includes(column) || child.notNullColumns?.includes(column),
    )
  );
}

function isConstant(value: unknown): value is string | number | boolean | bigint {
  // Avoid rebinding arbitrary objects with driver-specific serialization hooks.
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function appendPredicates(
  sql: string,
  ast: SimplePgSelectAst,
  predicates: readonly string[],
): string {
  // A matched scalar key already proves that the child has a WHERE clause.
  const limit = ast.hasLimitOne
    ? scanTopLevelKeywords(sql).find((token) => token.word === "LIMIT")?.start
    : undefined;
  const head = sql
    .slice(0, limit)
    .replace(/(?:;\s*)+$/u, "")
    .trimEnd();
  const tail = sql.slice(head.length);
  const space = limit === head.length ? " " : "";
  return `${head} AND ${predicates.join(" AND ")}${space}${tail}`;
}

class ReadConstraints {
  public readonly step: FuseStepEntry;
  public readonly ast: SimplePgSelectAst;
  public readonly table: TableOptimizerMetadata;
  public readonly bindings: Map<string, unknown>;

  public constructor(
    step: FuseStepEntry,
    ast: SimplePgSelectAst,
    table: TableOptimizerMetadata,
    bindings: Map<string, unknown>,
  ) {
    this.step = step;
    this.ast = ast;
    this.table = table;
    this.bindings = bindings;
  }

  public projectedColumn(
    property: string,
    resolver: ((prop: string) => string) | undefined,
  ): string | undefined {
    // Match the exact output name used by the CTE compiler, then trace that
    // output back to its physical column (e.g. related_id AS id is not id).
    const alias = resolveStepSqlColumn(this.step, property, resolver);
    return this.ast.selectAll
      ? alias
      : this.ast.columns.find((column) => column.outputAlias === alias)?.columnName;
  }

  public identifiesRow(columns: ReadonlySet<string>): boolean {
    const keys = [this.table.primaryKey, ...(this.table.uniqueColumns ?? [])];
    return keys.some(
      (key) => key.length > 0 && key.every((column) => columns.has(column)),
    );
  }
}

function analyzeRead(
  step: FuseStepEntry,
  metadata: Readonly<Record<string, TableOptimizerMetadata>>,
): ReadConstraints | undefined {
  if (step.kind !== "read") {
    // A parameter in SET, RETURNING, or an arbitrary expression says nothing
    // about which rows the write targets. Leave all writes untouched.
    return undefined;
  }
  const ast = parseOptimizablePgSelect(step.payload.sql, step.payload.params);
  const table = ast && metadata[ast.tableName];
  if (!ast || table?.tableName !== ast.tableName) {
    return undefined;
  }
  const bindings = new Map<string, unknown>();
  for (const predicate of ast.conjuncts) {
    const slot = predicate.paramIndices[0];
    if (predicate.operator !== "=" || !slot || bindings.has(predicate.columnName)) {
      return undefined;
    }
    bindings.set(predicate.columnName, step.payload.params[slot - 1]);
  }
  return new ReadConstraints(step, ast, table, bindings);
}

function referencedRow(
  fk: CompositeForeignKeyMetadata,
  child: ReadConstraints,
  reads: ReadonlyMap<string, ReadConstraints>,
  resolver: ((prop: string) => string) | undefined,
): ReadConstraints | undefined {
  let parent: ReadConstraints | undefined;
  const mappedColumns = new Set<string>();
  for (const [index, column] of fk.columns.entries()) {
    const token = child.bindings.get(column);
    if (!isCteColumnToken(token)) {
      continue;
    }
    const source = reads.get(token.stepId);
    const property = token.propertyPath[0];
    const referenced = fk.referencedColumns[index];
    if (
      !source ||
      (parent && parent !== source) ||
      source.table.tableName !== fk.referencedTable ||
      token.__singletripCteToken !== "scalar" ||
      token.propertyPath.length !== 1 ||
      !property ||
      !referenced ||
      source.projectedColumn(property, resolver) !== referenced
    ) {
      return undefined;
    }
    mappedColumns.add(referenced);
    parent = source;
  }
  // With only UNIQUE(tenant, sku), sku alone can point at a different
  // tenant's parent. Require an independent key in the mapped columns.
  return parent?.identifiesRow(mappedColumns) ? parent : undefined;
}

function propagateOntoRead(
  child: ReadConstraints,
  reads: ReadonlyMap<string, ReadConstraints>,
  resolver: ((prop: string) => string) | undefined,
): FuseStepEntry {
  const { step, ast, table } = child;
  const predicates: string[] = [];
  const values: unknown[] = [];
  for (const fk of table.compositeForeignKeys ?? []) {
    if (!isMandatory(fk, table)) {
      continue;
    }
    const parent = referencedRow(fk, child, reads, resolver);
    if (!parent) {
      continue;
    }
    for (const [index, column] of fk.columns.entries()) {
      const referenced = fk.referencedColumns[index];
      const value = referenced ? parent.bindings.get(referenced) : undefined;
      if (!column || child.bindings.has(column) || !isConstant(value)) {
        continue;
      }
      values.push(value);
      const slot = step.payload.params.length + values.length;
      predicates.push(
        `${quotePgIdent(ast.tableAlias)}.${quotePgIdent(column)} = $${String(slot)}`,
      );
      child.bindings.set(column, value);
    }
  }
  if (!predicates.length) {
    return step;
  }
  const sql = appendPredicates(step.payload.sql, ast, predicates);
  const params = [...step.payload.params, ...values];
  return { ...step, payload: { sql, params } };
}

export function propagateCompositeKeyPredicates(
  steps: readonly FuseStepEntry[],
  schemaMetadata: Readonly<Record<string, TableOptimizerMetadata>> | undefined,
  columnNameResolver: ((prop: string) => string) | undefined,
  enabled: boolean,
): readonly FuseStepEntry[] {
  if (!enabled || !schemaMetadata || steps.length < 2) {
    return steps;
  }
  const reads = new Map<string, ReadConstraints>();
  return steps.map((step) => {
    const read = analyzeRead(step, schemaMetadata);
    if (!read) {
      return step;
    }
    const result = propagateOntoRead(read, reads, columnNameResolver);
    reads.set(step.id, read);
    return result;
  });
}
