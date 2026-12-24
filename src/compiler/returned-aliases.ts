import ts from "typescript";
import { isPromiseAll, unwrapExpression } from "./database-operation.ts";
import { declaration } from "./local-bindings.ts";
import { isReplayable } from "./replay-annotations.ts";

// Returning a local can implicitly await an opaque call made on only one
// path. Trace the values that can reach the return, excluding predicates,
// other arguments, explicit awaits and nested function bodies.
export function returnedOpaqueAlias(
  statements: readonly ts.Statement[],
  source: ts.SourceFile,
): ts.CallExpression | undefined {
  const values = new Map<ts.Declaration, ts.Expression[]>();
  const returned: ts.Expression[] = [];
  const bind = (id: ts.Identifier, value: ts.Expression): void => {
    const decl = declaration(id);
    if (decl) {
      const items = values.get(decl) ?? [];
      items.push(value);
      values.set(decl, items);
    }
  };
  function collect(node: ts.Node): void {
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) {
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      bind(node.name, node.initializer);
    }
    if (ts.isBinaryExpression(node) && assignment(node) && ts.isIdentifier(node.left)) {
      bind(node.left, node.right);
    }
    if (ts.isReturnStatement(node) && node.expression) {
      returned.push(node.expression);
    }
    ts.forEachChild(node, collect);
  }
  statements.forEach(collect);
  const seen = new Set<ts.Declaration>();
  function follow(raw: ts.Expression, indirect: boolean): ts.CallExpression | undefined {
    const expr = unwrapExpression(raw);
    if (ts.isIdentifier(expr)) {
      const decl = declaration(expr);
      if (decl && !seen.has(decl)) {
        seen.add(decl);
        for (const value of values.get(decl) ?? []) {
          const bad = follow(value, true);
          if (bad) {
            return bad;
          }
        }
      }
    } else if (ts.isConditionalExpression(expr)) {
      return follow(expr.whenTrue, indirect) ?? follow(expr.whenFalse, indirect);
    } else if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (op === ts.SyntaxKind.CommaToken || assignment(expr)) {
        return follow(expr.right, true);
      }
      if (returnsEitherOperand(op)) {
        return follow(expr.left, indirect) ?? follow(expr.right, indirect);
      }
    } else if (indirect && ts.isCallExpression(expr)) {
      const stmt = ts.findAncestor(expr, ts.isStatement);
      if (stmt && (isPromiseAll(expr) || isReplayable(expr, stmt, source))) {
        return expr;
      }
    }
    return undefined;
  }
  for (const expr of returned) {
    const pending = follow(expr, false);
    if (pending) {
      return pending;
    }
  }
  return undefined;
}

function assignment(node: ts.BinaryExpression) {
  const op = node.operatorToken.kind;
  return (
    op === ts.SyntaxKind.EqualsToken ||
    op === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    op === ts.SyntaxKind.BarBarEqualsToken ||
    op === ts.SyntaxKind.QuestionQuestionEqualsToken
  );
}

export function returnsEitherOperand(op: ts.SyntaxKind): boolean {
  return (
    op === ts.SyntaxKind.AmpersandAmpersandToken ||
    op === ts.SyntaxKind.BarBarToken ||
    op === ts.SyntaxKind.QuestionQuestionToken
  );
}
