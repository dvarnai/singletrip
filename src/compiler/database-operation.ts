import ts from "typescript";
import { directQuery } from "./direct-query.ts";
import { inferQueryMethod } from "./query-wrapper.ts";
import { methodContract } from "./replay-classes.ts";
import { isWriteHelper } from "./replay-annotations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import { databaseReceiver } from "./database-receiver.ts";
export { unwrapExpression } from "./unwrap-expression.ts";

export function databaseOperation(node: ts.CallExpression): "read" | "write" | null {
  const operation = directQuery(node);
  if (operation) {
    return operation;
  }
  const { contract, method } = methodContract(node);
  if (contract === "write" || contract === "read") {
    return contract;
  }
  if (!method || contract === "barrier") {
    return null;
  }
  return inferQueryMethod(method);
}

export function isBuilderChain(call: ts.CallExpression): boolean {
  let receiver: ts.Expression = call;
  while (ts.isCallExpression(receiver)) {
    const target = receiver.expression;
    if (!ts.isPropertyAccessExpression(target)) {
      return false;
    }
    receiver = unwrapExpression(target.expression);
  }
  return databaseReceiver(receiver) === "builder";
}

export function expressionOperation(expression: ts.Expression): "read" | "write" | null {
  const root = unwrapExpression(expression);
  if (!ts.isCallExpression(root)) {
    return null;
  }
  if (isPromiseAll(root)) {
    const list = root.arguments[0];
    const writes =
      list &&
      ts.isArrayLiteralExpression(list) &&
      list.elements.some((item) => expressionOperation(item) === "write");
    return writes ? "write" : "read";
  }
  return databaseOperation(root) ?? (isWriteHelper(root) ? "write" : null);
}

export function isPromiseAll(node: ts.CallExpression): boolean {
  const target = node.expression;
  return (
    ts.isPropertyAccessExpression(target) &&
    ts.isIdentifier(target.expression) &&
    target.expression.text === "Promise" &&
    target.name.text === "all"
  );
}

// Only unconditional roots have a reliable operation kind. Follow the receiver
// links of a query builder, never a callback, predicate or other argument.
function isInChain(node: ts.CallExpression, root: ts.Expression): boolean {
  let expr = unwrapExpression(root);
  while (ts.isCallExpression(expr)) {
    if (expr === node) {
      return true;
    }
    const target = unwrapExpression(expr.expression);
    if (!ts.isPropertyAccessExpression(target) || !databaseOperation(expr)) {
      return false;
    }
    expr = unwrapExpression(target.expression);
  }
  return false;
}

export function isDirectOperation(
  node: ts.CallExpression,
  expression: ts.Expression,
): boolean {
  const expr = unwrapExpression(expression);
  if (!ts.isCallExpression(expr)) {
    return false;
  }
  if (!isPromiseAll(expr)) {
    return isInChain(node, expr);
  }
  const list = expr.arguments[0];
  return (
    !!list &&
    ts.isArrayLiteralExpression(list) &&
    list.elements.some((item) => isInChain(node, item))
  );
}

export function isLiteralBatch(node: ts.CallExpression): boolean {
  const list = node.arguments[0];
  if (!list || !ts.isArrayLiteralExpression(list)) {
    return false;
  }
  const kinds = new Set<string>();
  for (const item of list.elements) {
    if (!ts.isCallExpression(unwrapExpression(item))) {
      return false;
    }
    kinds.add(expressionOperation(item) ?? "read");
  }
  return kinds.size <= 1;
}
