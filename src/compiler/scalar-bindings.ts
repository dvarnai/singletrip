import ts from "typescript";
import { databaseReceiver } from "./database-receiver.ts";
import { directQuery } from "./direct-query.ts";
import { tryLowerGuardExpression } from "./guard-ast-lowering.ts";
import type { GuardBindings } from "./guard-bindings.ts";
import { declaration } from "./local-bindings.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

const substitutions = new WeakMap<ts.Node, string>();
const operators = new Map([
  [ts.SyntaxKind.PlusToken, "+"],
  [ts.SyntaxKind.MinusToken, "-"],
  [ts.SyntaxKind.AsteriskToken, "*"],
]);

function literalType(value: ts.Expression) {
  if (ts.isNumericLiteral(value) && Number.isFinite(Number(value.text))) {
    return "number";
  }
  if (ts.isStringLiteralLike(value)) {
    return "string";
  }
  if (
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword
  ) {
    return "boolean";
  }
  return undefined;
}

function stable(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    return stable(node.expression);
  }
  if (ts.isElementAccessExpression(node)) {
    return (
      ts.isNumericLiteral(node.argumentExpression) &&
      node.argumentExpression.text === "0" &&
      stable(node.expression)
    );
  }
  if (ts.isBinaryExpression(node)) {
    return stable(node.left) && stable(node.right);
  }
  if (ts.isParenthesizedExpression(node)) {
    return stable(node.expression);
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return node.operator === ts.SyntaxKind.ExclamationToken && stable(node.operand);
  }
  return ts.isIdentifier(node) || (ts.isExpression(node) && !!literalType(node));
}

function immutableInitializer(node: ts.Identifier) {
  const variable = declaration(node);
  return variable &&
    ts.isVariableDeclaration(variable) &&
    ts.isVariableDeclarationList(variable.parent) &&
    variable.parent.flags & ts.NodeFlags.Const
    ? variable.initializer
    : undefined;
}

function choice(
  expr: ts.ConditionalExpression,
  bindings: GuardBindings,
  numeric: boolean,
) {
  const a = literalType(expr.whenTrue);
  const b = literalType(expr.whenFalse);
  if (
    !a ||
    a !== b ||
    (numeric && a !== "number") ||
    !stable(expr.condition) ||
    !bindings.reference(expr.condition)
  ) {
    return undefined;
  }
  const guard = tryLowerGuardExpression(
    expr.condition,
    expr.getSourceFile(),
    bindings,
    false,
    "__stGuard",
  );
  return guard
    ? `__st.choose(${guard}, ${expr.whenTrue.getText()}, ${expr.whenFalse.getText()})`
    : undefined;
}

function lower(
  raw: ts.Expression,
  bindings: GuardBindings,
  numeric: boolean,
  depth = 0,
): string | undefined {
  if (depth > 10) {
    return undefined;
  }
  const expr = unwrapExpression(raw);
  if (numeric && literalType(expr) === "number") {
    return expr.getText();
  }
  const value = bindings.value(expr);
  if (value.kind === "count") {
    return `__st.count(${value.rows})`;
  }
  if (numeric && value.kind === "column" && stable(expr)) {
    return expr.getText();
  }
  if (ts.isIdentifier(expr)) {
    const init = immutableInitializer(expr);
    return init && bindings.reference(expr)
      ? lower(init, bindings, numeric, depth + 1)
      : undefined;
  }
  if (ts.isConditionalExpression(expr)) {
    return choice(expr, bindings, numeric);
  }
  if (!ts.isBinaryExpression(expr)) {
    return undefined;
  }
  const operator = operators.get(expr.operatorToken.kind);
  if (!operator) {
    return undefined;
  }
  const left = lower(expr.left, bindings, true, depth + 1);
  const right = lower(expr.right, bindings, true, depth + 1);
  return left && right ? `__st.arithmetic("${operator}", ${left}, ${right})` : undefined;
}

// Only replace direct value positions. Never turn a JS choice of SQL text,
// an options object or a callback argument into a captured parameter.
export function prepareScalarParameters(
  call: ts.CallExpression,
  bindings: GuardBindings,
  unsafe: (value: ts.Expression) => ts.Node | undefined,
): void {
  const target = call.expression;
  const args = call.arguments[1];
  if (
    !args ||
    !ts.isArrayLiteralExpression(args) ||
    !ts.isPropertyAccessExpression(target) ||
    target.name.text !== "query" ||
    databaseReceiver(target.expression) !== "client" ||
    !directQuery(call)
  ) {
    return;
  }
  for (const arg of args.elements) {
    if (!unsafe(arg)) {
      continue;
    }
    const sql = lower(arg, bindings, false);
    if (sql) {
      substitutions.set(arg, sql);
    }
  }
}

export function scalarSubstitution(node: ts.Node): string | undefined {
  return substitutions.get(node);
}
