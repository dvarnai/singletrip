import ts from "typescript";
import { isUnbound } from "./local-bindings.ts";
import { resolveReference } from "./relative-declarations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

export function inputLiteral(expr: ts.Expression): boolean {
  return (
    ts.isStringLiteralLike(expr) ||
    ts.isNumericLiteral(expr) ||
    ts.isBigIntLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(expr) && expr.text === "undefined" && isUnbound(expr)) ||
    (ts.isPrefixUnaryExpression(expr) &&
      expr.operator === ts.SyntaxKind.MinusToken &&
      (ts.isNumericLiteral(expr.operand) || ts.isBigIntLiteral(expr.operand)))
  );
}

function immutable(list: ts.VariableDeclarationList) {
  return !!(list.flags & ts.NodeFlags.Const) && !(list.flags & ts.NodeFlags.Using);
}

// Only input bindings and operations that cannot trigger coercion hooks or
// getters may decide which plan runs. A SQL result is never an input here.
export class InputDecision {
  private readonly owner: ts.Node;
  private readonly locals = new Set<ts.VariableDeclaration>();
  private readonly constants = new Map<ts.VariableDeclaration, boolean>();

  public constructor(owner: ts.Node) {
    this.owner = owner;
  }

  private identifier(name: ts.Identifier) {
    const binding = resolveReference(name);
    if (!binding || typeof binding === "string") {
      return false;
    }
    if (ts.isParameter(binding)) {
      return binding.parent === this.owner;
    }
    if (!ts.isVariableDeclaration(binding)) {
      return false;
    }
    if (this.locals.has(binding)) {
      return true;
    }
    // Unknown or cyclic aliases cannot grant a dynamic expression access
    // to the input-only path. Never inspect a module by running its code.
    const known = this.constants.get(binding);
    if (known !== undefined) {
      return known;
    }
    this.constants.set(binding, false);
    const list = binding.parent;
    const allowed =
      ts.isVariableDeclarationList(list) &&
      immutable(list) &&
      ts.isVariableStatement(list.parent) &&
      ts.isSourceFile(list.parent.parent) &&
      ts.isIdentifier(binding.name) &&
      !!binding.initializer &&
      this.accepts(binding.initializer);
    this.constants.set(binding, allowed);
    return allowed;
  }

  public accepts(expr: ts.Expression): boolean {
    const value = unwrapExpression(expr);
    if (inputLiteral(value)) {
      return true;
    }
    if (ts.isIdentifier(value)) {
      return this.identifier(value);
    }
    if (
      ts.isPrefixUnaryExpression(value) &&
      value.operator === ts.SyntaxKind.ExclamationToken
    ) {
      return this.accepts(value.operand);
    }
    if (ts.isBinaryExpression(value)) {
      const op = value.operatorToken.kind;
      return (
        (op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.AmpersandAmpersandToken ||
          op === ts.SyntaxKind.BarBarToken) &&
        this.accepts(value.left) &&
        this.accepts(value.right)
      );
    }
    return false;
  }

  public addConstants(stmt: ts.VariableStatement): boolean {
    if (!immutable(stmt.declarationList)) {
      return false;
    }
    for (const binding of stmt.declarationList.declarations) {
      if (
        !ts.isIdentifier(binding.name) ||
        !binding.initializer ||
        !this.accepts(binding.initializer)
      ) {
        return false;
      }
      this.locals.add(binding);
    }
    return true;
  }
}
