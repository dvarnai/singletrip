import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import { unwrapExpression } from "./database-operation.ts";
import { declaration } from "./local-bindings.ts";

function isStageLocal(id: ts.Identifier, statements: ReadonlySet<ts.Statement>): boolean {
  let binding: ts.Node | undefined = declaration(id);
  while (binding && ts.isBindingElement(binding)) {
    binding = binding.parent.parent;
  }
  if (!binding || !ts.isVariableDeclaration(binding)) {
    return false;
  }
  if (
    ts.isVariableDeclarationList(binding.parent) &&
    binding.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Using)
  ) {
    return false;
  }
  // A closure created in one stage can survive into another. Only mutate
  // locals recreated on each invocation, even inside a callback.
  if (
    ts.findAncestor(id, ts.isFunctionLike) !== ts.findAncestor(binding, ts.isFunctionLike)
  ) {
    return false;
  }
  return !!ts.findAncestor(
    binding,
    (node) => ts.isStatement(node) && statements.has(node),
  );
}

export function assignmentTarget(node: ts.Node): ts.Expression | undefined {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return node.left;
  }
  if (
    ts.isPostfixUnaryExpression(node) ||
    (ts.isPrefixUnaryExpression(node) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken))
  ) {
    return node.operand;
  }
  if (
    (ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    !ts.isVariableDeclarationList(node.initializer)
  ) {
    return node.initializer;
  }
  return undefined;
}

export function validateReplayMutations(
  statements: readonly ts.Statement[],
  source: ts.SourceFile,
  fileName: string,
): void {
  const stage = new Set(statements);
  const reject = (node: ts.Node): never => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    throw new UnfusableBarrierError(
      fileName + ":" + String(line),
      "Mutation may run twice during capture and replay. Assign only to local variables declared in this stage. Move effects outside fusion or put them in a separate /* @singletrip-barrier */ statement.",
    );
  };

  const checkTarget = (expr: ts.Expression): void => {
    const target = unwrapExpression(expr);
    if (ts.isIdentifier(target) && isStageLocal(target, stage)) {
      return;
    }
    if (ts.isArrayLiteralExpression(target)) {
      for (const element of target.elements) {
        if (!ts.isOmittedExpression(element)) {
          checkTarget(ts.isSpreadElement(element) ? element.expression : element);
        }
      }
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const prop of target.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          checkTarget(prop.name);
        } else if (ts.isPropertyAssignment(prop)) {
          checkTarget(prop.initializer);
        } else if (ts.isSpreadAssignment(prop)) {
          checkTarget(prop.expression);
        } else {
          reject(prop);
        }
      }
    } else if (
      ts.isBinaryExpression(target) &&
      target.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      // Destructuring default. The ordinary traversal also checks the RHS.
      checkTarget(target.left);
    } else {
      // Even a local object or array can alias state supplied by the caller.
      reject(target);
    }
  };

  // Unlike let, var can re-declare a parameter or an earlier stage's binding.
  const checkVarBinding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) {
      checkTarget(name);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) {
        checkVarBinding(element.name);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
      return;
    }
    if (ts.isDeleteExpression(node)) {
      reject(node);
    }
    if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) {
      for (const variable of node.declarations) {
        checkVarBinding(variable.name);
      }
    }
    const target = assignmentTarget(node);
    if (target) {
      checkTarget(target);
    }
    ts.forEachChild(node, visit);
  };
  for (const stmt of statements) {
    visit(stmt);
  }
}
