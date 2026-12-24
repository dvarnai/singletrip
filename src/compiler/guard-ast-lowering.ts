import ts from "typescript";
import type { FuseComparisonOperator } from "../core/types/fuse-comparison-operator.ts";
import type { GuardBindings } from "./guard-bindings.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

const COMPARISON_OPERATOR_MAP = new Map<
  ts.SyntaxKind,
  readonly [FuseComparisonOperator, FuseComparisonOperator]
>([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, ["=", "<>"]],
  [ts.SyntaxKind.EqualsEqualsToken, ["=", "<>"]],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, ["<>", "="]],
  [ts.SyntaxKind.ExclamationEqualsToken, ["<>", "="]],
  [ts.SyntaxKind.LessThanToken, ["<", ">="]],
  [ts.SyntaxKind.LessThanEqualsToken, ["<=", ">"]],
  [ts.SyntaxKind.GreaterThanToken, [">", "<="]],
  [ts.SyntaxKind.GreaterThanEqualsToken, [">=", "<"]],
]);

function resolveComparisonOperator(
  tokenKind: ts.SyntaxKind,
  negated: boolean,
): FuseComparisonOperator | null {
  const pair = COMPARISON_OPERATOR_MAP.get(tokenKind);
  if (!pair) {
    return null;
  }
  return negated ? pair[1] : pair[0];
}

function exists(guardIdent: string, rows: string, negated: boolean): string {
  return guardIdent + (negated ? ".notExists(" : ".exists(") + rows + ")";
}

// Only comparisons equivalent to empty or non-empty can use EXISTS. Capture
// always presents one symbolic row, irrespective of the real cardinality.
function lowerEmptiness(
  expr: ts.BinaryExpression,
  bindings: GuardBindings,
  negated: boolean,
  guardIdent: string,
): string | null {
  const left = bindings.value(expr.left);
  const reverse = left.kind !== "count";
  const count = reverse ? bindings.value(expr.right) : left;
  const literal = unwrapExpression(reverse ? expr.left : expr.right);
  if (count.kind !== "count" || !ts.isNumericLiteral(literal)) {
    return null;
  }
  const op = resolveComparisonOperator(expr.operatorToken.kind, negated);
  const n = Number(literal.text);
  if (n === 0) {
    if (op === "=" || op === (reverse ? ">=" : "<=")) {
      return exists(guardIdent, count.rows, true);
    }
    if (op === "<>" || op === (reverse ? "<" : ">")) {
      return exists(guardIdent, count.rows, false);
    }
  }
  if (n === 1) {
    if (op === (reverse ? ">" : "<")) {
      return exists(guardIdent, count.rows, true);
    }
    if (op === (reverse ? "<=" : ">=")) {
      return exists(guardIdent, count.rows, false);
    }
  }
  return null;
}

function operandIsCompilable(expr: ts.Expression, bindings: GuardBindings): boolean {
  const { kind } = bindings.value(expr);
  return kind === "concrete" || kind === "row" || kind === "column" || kind === "opaque";
}

function tryLowerBinaryExpression(
  binary: ts.BinaryExpression,
  sourceFile: ts.SourceFile,
  bindings: GuardBindings,
  negated: boolean,
  guardIdent: string,
): string | null {
  const tok = binary.operatorToken.kind;

  if (tok === ts.SyntaxKind.AmpersandAmpersandToken) {
    const left = tryLowerGuardExpression(
      binary.left,
      sourceFile,
      bindings,
      negated,
      guardIdent,
    );
    const right = tryLowerGuardExpression(
      binary.right,
      sourceFile,
      bindings,
      negated,
      guardIdent,
    );
    if (!left || !right) {
      return null;
    }
    const combinator = negated ? "or" : "and";
    return `${guardIdent}.${combinator}([${left}, ${right}])`;
  }

  if (tok === ts.SyntaxKind.BarBarToken) {
    const left = tryLowerGuardExpression(
      binary.left,
      sourceFile,
      bindings,
      negated,
      guardIdent,
    );
    const right = tryLowerGuardExpression(
      binary.right,
      sourceFile,
      bindings,
      negated,
      guardIdent,
    );
    if (!left || !right) {
      return null;
    }
    const combinator = negated ? "and" : "or";
    return `${guardIdent}.${combinator}([${left}, ${right}])`;
  }

  const lengthLowered = lowerEmptiness(binary, bindings, negated, guardIdent);
  if (lengthLowered) {
    return lengthLowered;
  }

  const sqlOp = resolveComparisonOperator(tok, negated);
  if (!sqlOp) {
    return null;
  }
  // JavaScript loose equality coerces types. Only its nullish idiom has
  // SQL semantics we can preserve for a symbolic value.
  if (
    (tok === ts.SyntaxKind.EqualsEqualsToken ||
      tok === ts.SyntaxKind.ExclamationEqualsToken) &&
    binary.left.kind !== ts.SyntaxKind.NullKeyword &&
    binary.right.kind !== ts.SyntaxKind.NullKeyword &&
    bindings.reference(binary)
  ) {
    return null;
  }
  if (
    !operandIsCompilable(binary.left, bindings) ||
    !operandIsCompilable(binary.right, bindings)
  ) {
    return null;
  }

  const leftCode = binary.left.getText(sourceFile);
  const rightCode = binary.right.getText(sourceFile);
  if (sqlOp === "<>") {
    return `${guardIdent}.not(${guardIdent}.compare(${leftCode}, "=", ${rightCode}))`;
  }
  return `${guardIdent}.compare(${leftCode}, "${sqlOp}", ${rightCode})`;
}

export function tryLowerGuardExpression(
  rawExpr: ts.Expression,
  sourceFile: ts.SourceFile,
  bindings: GuardBindings,
  negated: boolean,
  guardIdent: string,
): string | null {
  const expr = unwrapExpression(rawExpr);

  if (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.ExclamationToken
  ) {
    return tryLowerGuardExpression(
      expr.operand,
      sourceFile,
      bindings,
      !negated,
      guardIdent,
    );
  }

  if (ts.isBinaryExpression(expr)) {
    return tryLowerBinaryExpression(expr, sourceFile, bindings, negated, guardIdent);
  }

  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === "includes" &&
    expr.arguments.length === 1 &&
    expr.arguments[0] &&
    operandIsCompilable(expr.arguments[0], bindings) &&
    !bindings.reference(expr.expression.expression)
  ) {
    const candidateCode = expr.arguments[0].getText(sourceFile);
    const listCode = expr.expression.expression.getText(sourceFile);
    return `${guardIdent}.inList(${candidateCode}, ${listCode}, ${negated ? "true" : "false"})`;
  }

  return lowerTruthiness(expr, sourceFile, bindings, negated, guardIdent);
}

function lowerTruthiness(
  expr: ts.Expression,
  sourceFile: ts.SourceFile,
  bindings: GuardBindings,
  negated: boolean,
  guardIdent: string,
): string | null {
  const value = bindings.value(expr);
  if (value.kind === "count") {
    return exists(guardIdent, value.rows, negated);
  }
  if (value.kind === "predicate" && ts.isIdentifier(expr)) {
    return bindings.expand(value.expression, () =>
      tryLowerGuardExpression(
        value.expression,
        sourceFile,
        bindings,
        negated,
        guardIdent,
      ),
    );
  }
  if (!operandIsCompilable(expr, bindings)) {
    return null;
  }
  // isTrue tests a projected boolean and checks existence for a row.
  const text = expr.getText(sourceFile);
  return negated ? `${guardIdent}.isNotTrue(${text})` : `${guardIdent}.isTrue(${text})`;
}
