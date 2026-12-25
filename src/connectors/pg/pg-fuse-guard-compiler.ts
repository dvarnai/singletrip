import type { CteColumnToken } from "../../core/types/cte-column-token.ts";
import type { FuseGuardAst } from "../../core/types/fuse-guard-ast.ts";
import type { FuseOperand } from "../../core/types/fuse-operand.ts";
import type { FuseStepEntry } from "../../core/types/fuse-step-entry.ts";

export function camelToSnakeCase(identifier: string): string {
  return identifier.replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase();
}

export function quotePgIdent(identifier: string): string {
  if (identifier.includes("\u0000")) {
    throw new Error("PostgreSQL identifier cannot contain null bytes.");
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function resolveStepSqlColumn(
  step: FuseStepEntry | undefined,
  jsProp: string,
  columnNameResolver: ((prop: string) => string) | undefined,
): string {
  const mapped = step?.fieldToColumnMap?.[jsProp];
  if (mapped) {
    return mapped;
  }
  if (columnNameResolver) {
    return columnNameResolver(jsProp);
  }
  if (step && /[A-Z]/u.test(jsProp)) {
    const sql = step.payload.sql;
    if (!sql.includes(`"${jsProp}"`)) {
      const snake = camelToSnakeCase(jsProp);
      if (sql.includes(snake) || /\bselect\s+\*/iu.test(sql)) {
        return snake;
      }
    }
  }
  return jsProp;
}

export function buildTokenColumnExpr(
  token: CteColumnToken,
  stepMap: ReadonlyMap<string, FuseStepEntry>,
  columnNameResolver: ((prop: string) => string) | undefined,
  outParams: unknown[],
  tableAliasOverride?: string,
  preserveJsonType = false,
): string {
  const topProp = token.propertyPath[0] ?? "id";
  const sourceStep = stepMap.get(token.stepId);
  const sqlCol = resolveStepSqlColumn(sourceStep, topProp, columnNameResolver);
  const qualifier = quotePgIdent(tableAliasOverride ?? token.stepId);
  const baseExpr = `${qualifier}.${quotePgIdent(sqlCol)}`;

  if (token.propertyPath.length <= 1) {
    return baseExpr;
  }

  const jsonPathSegments = token.propertyPath.slice(1);
  outParams.push(jsonPathSegments);
  if (preserveJsonType) {
    return `(to_jsonb(${baseExpr}) #> $${String(outParams.length)}::text[])`;
  }
  return `(${baseExpr} #>> $${String(outParams.length)}::text[])`;
}

// The JS guard inspected rows[0]. A later matching row cannot authorize it.
function firstRow(stepId: string): string {
  const step = quotePgIdent(stepId);
  return `(SELECT * FROM ${step} LIMIT 1) AS ${step}`;
}

function numericField(field: string, nested: boolean, equality: boolean): string {
  if (nested) {
    // #>> returns text. Preserve JSON numbers for strict equality and use
    // numeric ordering, so e.g. 10 is never treated as smaller than 2.
    return equality
      ? `(CASE WHEN jsonb_typeof(${field}) = 'number' THEN (${field} #>> '{}')::double precision END)`
      : `(${field})::double precision`;
  }
  if (!equality) {
    return field;
  }
  // The default pg decoders expose bigint (including COUNT) and numeric as
  // strings. PostgreSQL's parameter inference would equate those with JS 1.
  return `(CASE WHEN pg_typeof(${field}) IN ('int2'::regtype, 'int4'::regtype, 'float4'::regtype, 'float8'::regtype, 'oid'::regtype) THEN ${field}::text::double precision END)`;
}

// Preserve the distinction between e.g. 1, "1" and true. Untyped parameters
// otherwise inherit the column type and PostgreSQL attempts a coercion.
function strictField(field: string, nested: boolean, value: unknown): string {
  if (typeof value === "number") {
    return numericField(field, nested, true);
  }
  const json = nested ? field : `to_jsonb(${field})`;
  if (typeof value === "boolean") {
    return `(CASE WHEN jsonb_typeof(${json}) = 'boolean' THEN (${json} #>> '{}')::boolean END)`;
  }
  if (typeof value === "string") {
    const native = nested
      ? ""
      : `WHEN pg_typeof(${field}) IN ('int8'::regtype, 'numeric'::regtype) THEN ${field}::text
       WHEN pg_typeof(${field}) IN ('bytea'::regtype, 'date'::regtype, 'timestamp'::regtype, 'timestamptz'::regtype, 'interval'::regtype) THEN NULL `;
    return `(CASE ${native}WHEN jsonb_typeof(${json}) = 'string' THEN ${json} #>> '{}' END COLLATE "C")`;
  }
  return field;
}

function compileCompareGuardExpr(
  ast: Extract<FuseGuardAst, { readonly kind: "compare" }>,
  stepMap: ReadonlyMap<string, FuseStepEntry>,
  columnNameResolver: ((prop: string) => string) | undefined,
  outParams: unknown[],
  resolveAlias: (stepId: string) => string | undefined,
): string {
  const equality = ast.operator === "=" || ast.operator === "<>";
  const source =
    ast.left.kind === "column" &&
    ast.right.kind === "value" &&
    !resolveAlias(ast.left.token.stepId)
      ? firstRow(ast.left.token.stepId)
      : undefined;
  const operand = (value: FuseOperand, other: FuseOperand): string => {
    if (value.kind === "value") {
      return "$" + String(outParams.push(value.value));
    }
    const token = value.token;
    const alias = resolveAlias(token.stepId);
    const strict = equality && other.kind === "value";
    const field = buildTokenColumnExpr(
      token,
      stepMap,
      columnNameResolver,
      outParams,
      alias,
      strict,
    );
    const nested = token.propertyPath.length > 1;
    const column = strict
      ? strictField(field, nested, other.value)
      : other.kind === "value" && typeof other.value === "number"
        ? numericField(field, nested, false)
        : field;
    return alias || source
      ? column
      : `(SELECT ${column} FROM ${quotePgIdent(token.stepId)} LIMIT 1)`;
  };
  const lhs = operand(ast.left, ast.right);
  const rhs = operand(ast.right, ast.left);
  const test = `${lhs} ${equality ? "=" : ast.operator} ${rhs}`;
  const predicate = source
    ? `EXISTS(SELECT 1 FROM ${source} WHERE ${test})`
    : `COALESCE((${test}), false)`;
  return ast.operator === "<>" ? `(NOT ${predicate})` : predicate;
}

export function compileGuardAstExpr(
  ast: FuseGuardAst,
  stepMap: ReadonlyMap<string, FuseStepEntry>,
  columnNameResolver: ((prop: string) => string) | undefined,
  outParams: unknown[],
  targetStepOverride?: { readonly stepId: string; readonly tableName: string },
): string {
  const resolveAlias = (stepId: string): string | undefined =>
    targetStepOverride?.stepId === stepId ? targetStepOverride.tableName : undefined;

  const wrapScalar = (token: CteColumnToken, predicateSuffix: string): string => {
    const alias = resolveAlias(token.stepId);
    const colExpr = buildTokenColumnExpr(
      token,
      stepMap,
      columnNameResolver,
      outParams,
      alias,
    );
    return alias
      ? `${colExpr} ${predicateSuffix}`
      : `EXISTS(SELECT 1 FROM ${firstRow(token.stepId)} WHERE ${colExpr} ${predicateSuffix})`;
  };

  switch (ast.kind) {
    case "constant":
      return ast.value ? "true" : "false";
    case "exists":
      return targetStepOverride?.stepId === ast.stepId
        ? "true"
        : `EXISTS(SELECT 1 FROM ${quotePgIdent(ast.stepId)})`;
    case "notExists":
      return `NOT EXISTS(SELECT 1 FROM ${quotePgIdent(ast.stepId)})`;
    case "isNull":
      return wrapScalar(ast.token, "IS NULL");
    case "isNotNull":
      return wrapScalar(ast.token, "IS NOT NULL");
    case "isTrue":
      return wrapScalar(ast.token, "IS TRUE");
    case "isNotTrue":
      return wrapScalar(ast.token, "IS NOT TRUE");
    case "inList": {
      if (ast.values.length === 0) {
        return ast.negated ? "true" : "false";
      }
      outParams.push(ast.values);
      const op = ast.negated ? "<> ALL" : "= ANY";
      return wrapScalar(ast.token, `${op}($${String(outParams.length)})`);
    }
    case "compare":
      return compileCompareGuardExpr(
        ast,
        stepMap,
        columnNameResolver,
        outParams,
        resolveAlias,
      );
    case "and":
      return `(${ast.items.map((item) => compileGuardAstExpr(item, stepMap, columnNameResolver, outParams, targetStepOverride)).join(" AND ")})`;
    case "or":
      return `(${ast.items.map((item) => compileGuardAstExpr(item, stepMap, columnNameResolver, outParams, targetStepOverride)).join(" OR ")})`;
    case "not":
      return `(NOT (${compileGuardAstExpr(ast.item, stepMap, columnNameResolver, outParams, targetStepOverride)}))`;
  }
}

export function extractPrimaryTableName(sqlText: string): string | null {
  const match =
    /^\s*(?:select\b[\s\S]*?\bfrom|update|delete\s+from)\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/iu.exec(
      sqlText,
    );
  return match?.[1] ?? match?.[2] ?? null;
}

export function astOnlyReferencesStep(ast: FuseGuardAst, stepId: string): boolean {
  switch (ast.kind) {
    case "constant":
    case "exists":
      return true;
    case "notExists":
      return false;
    case "isNull":
    case "isNotNull":
    case "isTrue":
    case "isNotTrue":
    case "inList":
      return ast.token.stepId === stepId;
    case "compare": {
      const leftOk = ast.left.kind === "value" || ast.left.token.stepId === stepId;
      const rightOk = ast.right.kind === "value" || ast.right.token.stepId === stepId;
      return leftOk && rightOk;
    }
    case "and":
    case "or":
      return ast.items.every((item) => astOnlyReferencesStep(item, stepId));
    case "not":
      return astOnlyReferencesStep(ast.item, stepId);
  }
}
