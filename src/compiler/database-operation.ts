import ts from "typescript";
import { databaseReceiver } from "./database-receiver.ts";

const BUILDERS = new Set([
  "select",
  "selectAll",
  "from",
  "where",
  "having",
  "groupBy",
  "orderBy",
  "limit",
  "offset",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "as",
  "values",
  "set",
  "returning",
  "returningAll",
  "onConflict",
  "onConflictDoNothing",
  "onConflictDoUpdate",
  "execute",
  "executeTakeFirst",
  "executeTakeFirstOrThrow",
  "$dynamic",
]);

export function unwrapExpression(expr: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isTypeAssertionExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    expr = expr.expression;
  }
  return expr;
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
  const text =
    value && ts.isTemplateExpression(value)
      ? value.head.text
      : value && ts.isStringLiteralLike(value)
        ? value.text
        : "";
  // Only a statically visible SELECT can safely relax the read-after-write rule.
  // This includes treating dynamic SQL and leading comments conservatively.
  return /^\s*select\b/iu.test(text) ? "read" : "write";
}

function isTableQuery(receiver: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(receiver)) {
    return false;
  }
  const query = receiver.expression;
  return (
    ts.isPropertyAccessExpression(query) &&
    query.name.text === "query" &&
    databaseReceiver(query.expression) === "drizzle"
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
  const receiver = databaseReceiver(target.expression);
  if (name === "query" && receiver === "pg") {
    return queryKind(node.arguments[0]);
  }
  if (receiver === "drizzle") {
    if (name === "select" || name === "selectDistinct") {
      return "read";
    }
    if (name === "insert" || name === "update" || name === "delete") {
      return "write";
    }
  }
  if (receiver === "kysely") {
    if (name === "selectFrom") {
      return "read";
    }
    if (name === "insertInto" || name === "updateTable" || name === "deleteFrom") {
      return "write";
    }
  }
  if ((name === "findFirst" || name === "findMany") && isTableQuery(owner)) {
    return "read";
  }
  return null;
}

export function isKyselyUpdate(call: ts.CallExpression): boolean {
  let receiver: ts.Expression = call;
  while (ts.isCallExpression(receiver)) {
    const target = receiver.expression;
    if (!ts.isPropertyAccessExpression(target)) {
      return false;
    }
    if (target.name.text === "updateTable") {
      return databaseReceiver(target.expression) === "kysely";
    }
    receiver = unwrapExpression(target.expression);
  }
  return false;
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
  return databaseOperation(root);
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
