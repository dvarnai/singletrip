import ts from "typescript";

// Match the actual call chain. Text inside a SQL string, argument or comment
// never classifies its enclosing call as a database operation.
const READ_ROOTS = new Set([
  "select",
  "selectDistinct",
  "selectFrom",
  "findFirst",
  "findMany",
]);
const WRITE_ROOTS = new Set([
  "insert",
  "update",
  "delete",
  "insertInto",
  "updateTable",
  "deleteFrom",
]);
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

function leaf(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) {
    return expr.text;
  }
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : "";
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
    leaf(query.expression) === "db"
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
  const receiver = leaf(owner);
  if (name === "query" && /^(?:db|pg|client|pool|pgClient)$/u.test(receiver)) {
    return queryKind(node.arguments[0]);
  }
  if (/^(?:db|kysely)$/u.test(receiver)) {
    if (WRITE_ROOTS.has(name)) {
      return "write";
    }
    if (READ_ROOTS.has(name)) {
      return "read";
    }
  }
  if ((name === "findFirst" || name === "findMany") && isTableQuery(owner)) {
    return "read";
  }
  if (
    /^(?:repo|repository|.*Repo|.*Repository)$/u.test(receiver) &&
    (name === "findById" || name === "findByIds")
  ) {
    return "read";
  }
  if (/^(?:session|.*Session)$/u.test(receiver)) {
    if (name === "mutate") {
      return "write";
    }
    if (name === "readWithGuards" || name === "coalesce") {
      return "read";
    }
  }
  return null;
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
