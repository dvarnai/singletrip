import { UnfusableBarrierError } from "../../core/errors/unfusable-barrier-error.ts";
import { isPlainBranchRead } from "../../core/sql-intent.ts";
import { isCteColumnToken } from "../../core/symbolic-cte-proxy.ts";
import type { CteColumnToken } from "../../core/types/cte-column-token.ts";
import type { FuseGuardAst } from "../../core/types/fuse-guard-ast.ts";
import type { FuseScalarExpression } from "../../core/types/fuse-scalar-expression.ts";
import type { FuseStepEntry } from "../../core/types/fuse-step-entry.ts";
import type { UnifiedFusePlanSpec } from "../../core/types/unified-fuse-plan-spec.ts";
import {
  buildTokenColumnExpr,
  compileGuardAstExpr,
  quotePgIdent,
} from "./pg-fuse-guard-compiler.ts";

function unsupported(reason: string): never {
  throw new UnfusableBarrierError("conditional SQL", reason);
}

export class PgFlowExpression {
  private readonly steps: ReadonlyMap<string, FuseStepEntry>;
  private readonly resolver: UnifiedFusePlanSpec["columnNameResolver"];
  private readonly params: unknown[];
  private readonly refs: Set<string>;

  public constructor(
    steps: ReadonlyMap<string, FuseStepEntry>,
    resolver: UnifiedFusePlanSpec["columnNameResolver"],
    params: unknown[],
    refs: Set<string>,
  ) {
    this.steps = steps;
    this.resolver = resolver;
    this.params = params;
    this.refs = refs;
  }

  private step(id: string): string {
    if (!this.steps.get(id)?.hasReturning) {
      return unsupported("The expression must reference captured rows.");
    }
    this.refs.add(id);
    return quotePgIdent(id);
  }

  private literal(value: unknown): string {
    const type =
      typeof value === "number" && Number.isFinite(value)
        ? "double precision"
        : typeof value === "string"
          ? "text"
          : typeof value === "boolean"
            ? "boolean"
            : null;
    if (!type) {
      return unsupported(
        "Only string, boolean and finite numeric literals are supported.",
      );
    }
    return "$" + String(this.params.push(value)) + "::" + type;
  }

  // A scalar is taken from rows[0], even when a later row happens to match.
  private field(token: CteColumnToken): string {
    if (token.__singletripCteToken !== "scalar" || token.propertyPath.length !== 1) {
      return unsupported("Use one projected field of the first row.");
    }
    const source = this.step(token.stepId);
    const expr = buildTokenColumnExpr(token, this.steps, this.resolver, this.params);
    return `(SELECT ${expr} FROM ${source} LIMIT 1)`;
  }

  // Keep the write compiler aware of referenced tables, including predicates
  // embedded in a scalar rather than bound as standalone columns.
  private trackSources(ast: FuseGuardAst): void {
    switch (ast.kind) {
      case "constant":
        return;
      case "exists":
      case "notExists":
        this.step(ast.stepId);
        return;
      case "compare":
        for (const value of [ast.left, ast.right]) {
          if (value.kind === "column") {
            this.step(value.token.stepId);
          }
        }
        return;
      case "and":
      case "or":
        for (const item of ast.items) {
          this.trackSources(item);
        }
        return;
      case "not":
        this.trackSources(ast.item);
        return;
      case "inList":
      case "isNotNull":
      case "isNotTrue":
      case "isNull":
      case "isTrue":
        this.step(ast.token.stepId);
    }
  }

  public predicate(ast: FuseGuardAst): string {
    this.trackSources(ast);
    return compileGuardAstExpr(ast, this.steps, this.resolver, this.params);
  }

  private numeric(value: CteColumnToken | FuseScalarExpression | number): string {
    if (typeof value === "number") {
      return this.literal(value);
    }
    if (!isCteColumnToken(value)) {
      return this.scalar(value);
    }
    // pg decodes bigint and numeric as strings. Abort instead of treating a
    // concatenation or an absent column as a numeric database mutation.
    const field = this.field(value);
    return `(CASE WHEN pg_typeof(${field}) IN ('int2'::regtype, 'int4'::regtype, 'float4'::regtype, 'float8'::regtype)
        AND ${field} IS NOT NULL THEN ${field}::text::double precision
        ELSE ('Unsupported numeric field ' || pg_typeof(${field})::text)::double precision END)`;
  }

  public scalar(expr: FuseScalarExpression): string {
    switch (expr.kind) {
      case "count":
        return `(SELECT count(*)::double precision FROM ${this.step(expr.stepId)})`;
      case "choice":
        return `(CASE WHEN ${this.predicate(expr.condition)} THEN ${this.literal(expr.yes)} ELSE ${this.literal(expr.no)} END)`;
      case "arithmetic":
        return `(${this.numeric(expr.left)} ${expr.operator} ${this.numeric(expr.right)})`;
    }
  }
}

export function branchCte(
  plan: UnifiedFusePlanSpec,
  steps: ReadonlyMap<string, FuseStepEntry>,
  params: unknown[],
): string {
  const left = plan.steps.at(-2);
  const right = plan.steps.at(-1);
  const path = plan.readBranch;
  if (
    !path ||
    !left ||
    !right ||
    left.id !== path.whenTrue ||
    right.id !== path.whenFalse ||
    plan.steps.some((step) => step.kind !== "read") ||
    !isPlainBranchRead(left.payload.sql) ||
    !isPlainBranchRead(right.payload.sql)
  ) {
    return unsupported("Conditional reads must end with two plain SELECT statements.");
  }
  const test = new PgFlowExpression(steps, plan.columnNameResolver, params, new Set());
  return `"_st_read_branch" AS MATERIALIZED (SELECT (${test.predicate(path.condition)}) IS TRUE AS "take_first")`;
}
