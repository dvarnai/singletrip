import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import { extractCteStepId, isCteColumnToken } from "./symbolic-cte-proxy.ts";
import type { FuseGuardAst } from "./types/fuse-guard-ast.ts";
import type { FuseScalarExpression } from "./types/fuse-scalar-expression.ts";
import type { UnifiedFusePlanSpec } from "./types/unified-fuse-plan-spec.ts";

function invalid(reason: string): never {
  throw new UnfusableBarrierError("scalar expression", reason);
}

function numericOperand(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (value instanceof FuseScalar) {
    const expr = value.expression;
    if (expr.kind !== "choice" || typeof expr.yes === "number") {
      return expr;
    }
  }
  if (
    isCteColumnToken(value) &&
    value.__singletripCteToken === "scalar" &&
    value.propertyPath.length === 1
  ) {
    return value;
  }
  return invalid("Arithmetic requires a number, a scalar column or a row count.");
}

// Keep these distinct from ordinary object parameters. Only a connector
// with explicit support can interpret them, never JSON serialization.
export class FuseScalar {
  public readonly expression: FuseScalarExpression;

  private constructor(expression: FuseScalarExpression) {
    this.expression = expression;
  }

  public static choose<T extends string | number | boolean>(
    condition: FuseGuardAst,
    yes: T,
    no: T,
  ): T {
    if (
      typeof yes !== typeof no ||
      !["number", "string", "boolean"].includes(typeof yes) ||
      (typeof yes === "number" && (!Number.isFinite(yes) || !Number.isFinite(no)))
    ) {
      return invalid("A conditional needs two literals of the same scalar type.");
    }
    return new FuseScalar({ kind: "choice", condition, yes, no }) as unknown as T;
  }

  public static count(rows: unknown): number {
    const stepId = Array.isArray(rows) && extractCteStepId(rows);
    if (!stepId) {
      return invalid("A count must refer to the rows of a captured query.");
    }
    return new FuseScalar({ kind: "count", stepId }) as unknown as number;
  }

  public static arithmetic(
    operator: "+" | "-" | "*",
    left: unknown,
    right: unknown,
  ): number {
    if (!["+", "-", "*"].includes(operator)) {
      return invalid("Unsupported arithmetic operation.");
    }
    return new FuseScalar({
      kind: "arithmetic",
      operator,
      left: numericOperand(left),
      right: numericOperand(right),
    }) as unknown as number;
  }

  public toJSON(): never {
    return invalid("Bind a scalar directly as a query parameter.");
  }

  public [Symbol.toPrimitive](): never {
    return invalid("A captured scalar cannot be coerced in JavaScript.");
  }
}

export function usesFlowExpressions(plan: UnifiedFusePlanSpec): boolean {
  return (
    Boolean(plan.readBranch) ||
    plan.steps.some((step) =>
      step.payload.params.some((value) => value instanceof FuseScalar),
    )
  );
}
