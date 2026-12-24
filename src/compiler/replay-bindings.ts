import ts from "typescript";
import { databaseOperation, unwrapExpression } from "./database-operation.ts";
import { declaration, isGlobal } from "./local-bindings.ts";
import { resolveReference } from "./relative-declarations.ts";

export function isMemoizedCall(node: ts.CallExpression): boolean {
  const target = node.expression;
  const origin = resolveReference(target);
  if (
    origin === "singletrip:generateUuidV7" ||
    origin === "crypto:randomUUID" ||
    origin === "node:crypto:randomUUID"
  ) {
    return true;
  }
  if (!ts.isPropertyAccessExpression(target) || !ts.isIdentifier(target.expression)) {
    return false;
  }
  const owner = target.expression;
  return (
    ((owner.text === "Date" && target.name.text === "now") ||
      (owner.text === "crypto" && target.name.text === "randomUUID")) &&
    isGlobal(owner)
  );
}

export function isCurrentDate(node: ts.NewExpression): boolean {
  return (
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Date" &&
    !node.arguments?.length &&
    isGlobal(node.expression)
  );
}

export function isCollectionProjection(node: ts.CallExpression): boolean {
  let receiver: ts.Expression = node;
  while (ts.isCallExpression(receiver)) {
    const target = receiver.expression;
    const callback = receiver.arguments[0];
    if (
      !ts.isPropertyAccessExpression(target) ||
      (target.name.text !== "map" && target.name.text !== "filter") ||
      !callback ||
      !ts.isArrowFunction(callback)
    ) {
      return false;
    }
    receiver = unwrapExpression(target.expression);
  }
  if (ts.isArrayLiteralExpression(receiver)) {
    return true;
  }
  if (!ts.isIdentifier(receiver)) {
    return false;
  }
  const binding = declaration(receiver);
  if (
    !binding ||
    !ts.isVariableDeclaration(binding) ||
    !binding.initializer ||
    !ts.isVariableDeclarationList(binding.parent) ||
    !(binding.parent.flags & ts.NodeFlags.Const)
  ) {
    return false;
  }
  const init = unwrapExpression(binding.initializer);
  if (!ts.isAwaitExpression(init)) {
    return ts.isArrayLiteralExpression(init);
  }
  const query = unwrapExpression(init.expression);
  return ts.isCallExpression(query) && databaseOperation(query) !== null;
}
