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

function resolveStepSqlColumn(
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
  return `(${baseExpr} #>> $${String(outParams.length)}::text[])`;
}

function compileOperandExpr(
  operand: FuseOperand,
  stepMap: ReadonlyMap<string, FuseStepEntry>,
  columnNameResolver: ((prop: string) => string) | undefined,
  outParams: unknown[],
  tableAliasOverride?: string,
): string {
  if (operand.kind === "column") {
    return buildTokenColumnExpr(
      operand.token,
      stepMap,
      columnNameResolver,
      outParams,
      tableAliasOverride,
    );
  }
  outParams.push(operand.value);
  return `$${String(outParams.length)}`;
}

function compileCompareGuardExpr(
  ast: Extract<FuseGuardAst, { readonly kind: "compare" }>,
  stepMap: ReadonlyMap<string, FuseStepEntry>,
  columnNameResolver: ((prop: string) => string) | undefined,
  outParams: unknown[],
  resolveAlias: (stepId: string) => string | undefined,
): string {
  if (
    ast.left.kind === "column" &&
    ast.right.kind === "value" &&
    !resolveAlias(ast.left.token.stepId)
  ) {
    const colExpr = buildTokenColumnExpr(
      ast.left.token,
      stepMap,
      columnNameResolver,
      outParams,
    );
    const rhs = compileOperandExpr(ast.right, stepMap, columnNameResolver, outParams);
    return `EXISTS(SELECT 1 FROM ${quotePgIdent(ast.left.token.stepId)} WHERE ${colExpr} ${ast.operator} ${rhs})`;
  }
  const lhsAlias =
    ast.left.kind === "column" ? resolveAlias(ast.left.token.stepId) : undefined;
  const rhsAlias =
    ast.right.kind === "column" ? resolveAlias(ast.right.token.stepId) : undefined;
  const lhs =
    ast.left.kind === "column" && !lhsAlias
      ? `(SELECT ${buildTokenColumnExpr(ast.left.token, stepMap, columnNameResolver, outParams)} FROM ${quotePgIdent(ast.left.token.stepId)} LIMIT 1)`
      : compileOperandExpr(ast.left, stepMap, columnNameResolver, outParams, lhsAlias);
  const rhs =
    ast.right.kind === "column" && !rhsAlias
      ? `(SELECT ${buildTokenColumnExpr(ast.right.token, stepMap, columnNameResolver, outParams)} FROM ${quotePgIdent(ast.right.token.stepId)} LIMIT 1)`
      : compileOperandExpr(ast.right, stepMap, columnNameResolver, outParams, rhsAlias);
  return `COALESCE((${lhs} ${ast.operator} ${rhs}), false)`;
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
      : `EXISTS(SELECT 1 FROM ${quotePgIdent(token.stepId)} WHERE ${colExpr} ${predicateSuffix})`;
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
