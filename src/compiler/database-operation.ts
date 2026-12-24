import ts from "typescript";
import { classifySqlIntent } from "../core/sql-intent.ts";
import { isAuditedLookup } from "./replay-classes.ts";
import { isWriteHelper } from "./replay-annotations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import { databaseReceiver, isSession } from "./database-receiver.ts";
import { queryBuilders } from "./query-contracts.ts";
export { unwrapExpression } from "./unwrap-expression.ts";

const BUILDERS = new Set(queryBuilders.chains);

function isRelational(kind: string | null) {
  return kind === "relational" || kind === "relationalClient";
}

function queryKind(arg: ts.Expression | undefined): "read" | "write" {
  if (arg && ts.isObjectLiteralExpression(arg)) {
    const field = arg.properties.find(
      (prop) =>
        ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
        prop.name.text === "text",
    );
    return queryKind(
      field && ts.isPropertyAssignment(field) ? field.initializer : undefined,
    );
  }
  const value = arg && ts.isTaggedTemplateExpression(arg) ? arg.template : arg;
  // A tagged SQL template binds values. Plain template substitutions can
  // replace arbitrary SQL, so only classify complete static text there.
  const text =
    value && ts.isStringLiteralLike(value)
      ? value.text
      : arg &&
          ts.isTaggedTemplateExpression(arg) &&
          value &&
          ts.isTemplateExpression(value)
        ? value.head.text +
          value.templateSpans.map((span) => " $1 " + span.literal.text).join("")
        : "";
  return classifySqlIntent(text) === "read" ? "read" : "write";
}

function isTableQuery(receiver: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(receiver)) {
    return false;
  }
  const query = receiver.expression;
  return (
    ts.isPropertyAccessExpression(query) &&
    query.name.text === "query" &&
    isRelational(databaseReceiver(query.expression))
  );
}

export function databaseOperation(node: ts.CallExpression): "read" | "write" | null {
  const target = unwrapExpression(node.expression);
  if (!ts.isPropertyAccessExpression(target)) {
    return null;
  }
  const name = target.name.text;
  const owner = unwrapExpression(target.expression);
  if (ts.isCallExpression(owner)) {
    return BUILDERS.has(name) ? databaseOperation(owner) : null;
  }
  if (isAuditedLookup(node)) {
    return "read";
  }
  const receiver = databaseReceiver(target.expression);
  if (name === "mutate" && isSession(receiver)) {
    return "write";
  }
  if (name === "query" && (receiver === "client" || receiver === "pool")) {
    return queryKind(node.arguments[0]);
  }
  const profile =
    receiver === "builder"
      ? queryBuilders.builder
      : isRelational(receiver)
        ? queryBuilders.relational
        : undefined;
  if (profile?.reads.includes(name)) {
    return "read";
  }
  if (profile?.writes.includes(name)) {
    return "write";
  }
  if (queryBuilders.relational.tableReads.includes(name) && isTableQuery(owner)) {
    return "read";
  }
  return null;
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
