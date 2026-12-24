import ts from "typescript";
import type { FuseComparisonOperator } from "../core/types/fuse-comparison-operator.ts";
import { directQuery } from "./direct-query.ts";
import { declaration } from "./local-bindings.ts";
import { directResultKind, inferredMethod } from "./query-wrapper.ts";
import { methodContract } from "./replay-classes.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

export function expressionReferencesVars(
  node: ts.Node,
  varNames: ReadonlySet<string>,
): string | null {
  let matched: string | null = null;
  const visit = (child: ts.Node): void => {
    if (matched !== null) {
      return;
    }
    if (ts.isIdentifier(child) && varNames.has(child.text)) {
      const parent = child.parent;
      const isPropertyName =
        ts.isPropertyAccessExpression(parent) && parent.name === child;
      if (!isPropertyName) {
        matched = child.text;
        return;
      }
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return matched;
}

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

// A single symbolic row stands in for every cardinality during capture. Only
// an emptiness test on a known result list is equivalent to SQL EXISTS.
function knownRows(id: ts.Identifier): boolean {
  const binding = declaration(id);
  if (!binding) {
    return false;
  }
  const property =
    ts.isBindingElement(binding) && ts.isObjectBindingPattern(binding.parent)
      ? (binding.propertyName ?? binding.name)
      : null;
  const variable = property ? binding.parent.parent : binding;
  if (!ts.isVariableDeclaration(variable) || !variable.initializer) {
    return false;
  }
  const init = unwrapExpression(variable.initializer);
  const access = ts.isPropertyAccessExpression(init) && init.name.text === "rows";
  const result = awaitedResult(access ? unwrapExpression(init.expression) : init);
  if (property) {
    return (
      !access &&
      ts.isIdentifier(property) &&
      property.text === "rows" &&
      result === "result"
    );
  }
  return access ? result === "result" : result === "rows" || result === "set";
}

function awaitedResult(awaited: ts.Expression) {
  if (!ts.isAwaitExpression(awaited)) {
    return undefined;
  }
  const call = unwrapExpression(awaited.expression);
  if (!ts.isCallExpression(call)) {
    return undefined;
  }
  if (directQuery(call)) {
    return directResultKind(call);
  }
  const { method } = methodContract(call);
  return method && inferredMethod(method)?.result;
}

// Keep a local alias of rows.length from becoming a captured JS constant.
// Track the two paths separately because a value can appear both directly
// and inside a length expression in the same guard.
function readsSymbolicLength(expr: ts.Expression, dbVars: ReadonlySet<string>): boolean {
  const plain = new Set<ts.Node>();
  const counted = new Set<ts.Node>();
  function visit(node: ts.Node, length: boolean): boolean {
    const seen = length ? counted : plain;
    if (seen.has(node) || ts.isTypeNode(node)) {
      return false;
    }
    seen.add(node);
    if (ts.isPropertyAccessExpression(node)) {
      return visit(node.expression, length || node.name.text === "length");
    }
    if (ts.isIdentifier(node)) {
      if (dbVars.has(node.text)) {
        return length;
      }
      const decl = declaration(node);
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        return visit(decl.initializer, length);
      }
      return false;
    }
    return !!ts.forEachChild(node, (child) => visit(child, length));
  }
  return dbVars.size > 0 && visit(expr, false);
}

function tryLowerLengthCheck(
  binary: ts.BinaryExpression,
  sourceFile: ts.SourceFile,
  dbVars: ReadonlySet<string>,
  negated: boolean,
  guardIdent: string,
): string | null {
  if (
    ts.isPropertyAccessExpression(binary.left) &&
    binary.left.name.text === "length" &&
    ts.isIdentifier(binary.left.expression) &&
    dbVars.has(binary.left.expression.text) &&
    ts.isNumericLiteral(binary.right) &&
    binary.right.text === "0" &&
    knownRows(binary.left.expression)
  ) {
    const targetText = binary.left.expression.getText(sourceFile);
    const op = binary.operatorToken.kind;
    if (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.LessThanEqualsToken
    ) {
      return negated
        ? `${guardIdent}.exists(${targetText})`
        : `${guardIdent}.notExists(${targetText})`;
    }
    if (
      op === ts.SyntaxKind.GreaterThanToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken
    ) {
      return negated
        ? `${guardIdent}.notExists(${targetText})`
        : `${guardIdent}.exists(${targetText})`;
    }
  }
  return null;
}

function operandIsCompilable(expr: ts.Expression, dbVars: ReadonlySet<string>): boolean {
  const referenced = expressionReferencesVars(expr, dbVars);
  if (!referenced) {
    return true;
  }
  const clean = unwrapParens(expr);
  if (ts.isIdentifier(clean)) {
    return !knownRows(clean);
  }
  if (ts.isPropertyAccessExpression(clean)) {
    return clean.name.text !== "length" && operandIsCompilable(clean.expression, dbVars);
  }
  return false;
}

function tryLowerBinaryExpression(
  binary: ts.BinaryExpression,
  sourceFile: ts.SourceFile,
  dbVars: ReadonlySet<string>,
  negated: boolean,
  guardIdent: string,
): string | null {
  const tok = binary.operatorToken.kind;

  if (tok === ts.SyntaxKind.AmpersandAmpersandToken) {
    const left = tryLowerGuardExpression(
      binary.left,
      sourceFile,
      dbVars,
      negated,
      guardIdent,
    );
    const right = tryLowerGuardExpression(
      binary.right,
      sourceFile,
      dbVars,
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
      dbVars,
      negated,
      guardIdent,
    );
    const right = tryLowerGuardExpression(
      binary.right,
      sourceFile,
      dbVars,
      negated,
      guardIdent,
    );
    if (!left || !right) {
      return null;
    }
    const combinator = negated ? "and" : "or";
    return `${guardIdent}.${combinator}([${left}, ${right}])`;
  }

  const lengthLowered = tryLowerLengthCheck(
    binary,
    sourceFile,
    dbVars,
    negated,
    guardIdent,
  );
  if (lengthLowered) {
    return lengthLowered;
  }

  const sqlOp = resolveComparisonOperator(tok, negated);
  if (!sqlOp || readsSymbolicLength(binary, dbVars)) {
    return null;
  }
  if (
    !operandIsCompilable(binary.left, dbVars) ||
    !operandIsCompilable(binary.right, dbVars)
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
  dbVars: ReadonlySet<string>,
  negated: boolean,
  guardIdent: string,
): string | null {
  const expr = unwrapParens(rawExpr);

  if (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.ExclamationToken
  ) {
    return tryLowerGuardExpression(
      expr.operand,
      sourceFile,
      dbVars,
      !negated,
      guardIdent,
    );
  }

  if (ts.isBinaryExpression(expr)) {
    return tryLowerBinaryExpression(expr, sourceFile, dbVars, negated, guardIdent);
  }

  if (readsSymbolicLength(expr, dbVars)) {
    return null;
  }

  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === "includes" &&
    expr.arguments.length === 1 &&
    expr.arguments[0] &&
    operandIsCompilable(expr.arguments[0], dbVars) &&
    !expressionReferencesVars(expr.expression.expression, dbVars)
  ) {
    const candidateCode = expr.arguments[0].getText(sourceFile);
    const listCode = expr.expression.expression.getText(sourceFile);
    return `${guardIdent}.inList(${candidateCode}, ${listCode}, ${negated ? "true" : "false"})`;
  }

  return lowerTruthiness(expr, sourceFile, dbVars, negated, guardIdent);
}

function lowerTruthiness(
  expr: ts.Expression,
  sourceFile: ts.SourceFile,
  dbVars: ReadonlySet<string>,
  negated: boolean,
  guardIdent: string,
): string | null {
  const referenced = expressionReferencesVars(expr, dbVars);
  // Both [] and a populated list are truthy. SQL EXISTS is not equivalent.
  if (referenced && ts.isIdentifier(expr) && knownRows(expr)) {
    return null;
  }
  // A projected scalar can be false even when the query returned a row.
  // The boolean builders also handle row references and concrete values.
  if (
    !referenced ||
    ts.isIdentifier(expr) ||
    (ts.isPropertyAccessExpression(expr) && operandIsCompilable(expr, dbVars))
  ) {
    const text = expr.getText(sourceFile);
    return negated ? `${guardIdent}.isNotTrue(${text})` : `${guardIdent}.isTrue(${text})`;
  }

  return null;
}
