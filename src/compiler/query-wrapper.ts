import ts from "typescript";
import { databaseReceiver } from "./database-receiver.ts";
import { directQuery } from "./direct-query.ts";
import { importedOperator, sqlExpressions, sqlTags } from "./query-contracts.ts";
import { decoratorName } from "./replay-decorators.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

// Inspect the *entire* wrapper. Do not infer safety from a SQL-looking call
// somewhere inside a method, a method name or a declared Promise result.
function dataArgument(arg: ts.Expression): boolean {
  const expr = unwrapExpression(arg);
  if (
    ts.isIdentifier(expr) ||
    ts.isLiteralExpression(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return dataArgument(expr.expression);
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.every(
      (prop) =>
        (ts.isShorthandPropertyAssignment(prop) && !prop.objectAssignmentInitializer) ||
        (ts.isPropertyAssignment(prop) &&
          !ts.isComputedPropertyName(prop.name) &&
          dataArgument(prop.initializer)),
    );
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.every(dataArgument);
  }
  if (ts.isCallExpression(expr)) {
    return (
      importedOperator(expr.expression, sqlExpressions) &&
      expr.arguments.every(dataArgument)
    );
  }
  if (ts.isTaggedTemplateExpression(expr) && importedOperator(expr.tag, sqlTags)) {
    return (
      ts.isNoSubstitutionTemplateLiteral(expr.template) ||
      expr.template.templateSpans.every((span) => dataArgument(span.expression))
    );
  }
  return false;
}

function safeReceiver(owner: ts.Expression): boolean {
  // A known factory can bind a session outside a workflow. Constructing it
  // here would repeat the factory and every call inside its arguments.
  let base = owner;
  while (ts.isPropertyAccessExpression(base) && !ts.isOptionalChain(base)) {
    base = base.expression;
  }
  if (!ts.isIdentifier(base) && base.kind !== ts.SyntaxKind.ThisKeyword) {
    return false;
  }
  const receiver = databaseReceiver(owner);
  if (
    receiver === "client" ||
    receiver === "relational" ||
    receiver === "sqlSession" ||
    receiver === "relationalSession"
  ) {
    return true;
  }
  return (
    ts.isPropertyAccessExpression(owner) &&
    ts.isPropertyAccessExpression(owner.expression) &&
    owner.expression.name.text === "query" &&
    databaseReceiver(owner.expression.expression) === "relational"
  );
}

function simpleCall(call: ts.CallExpression): boolean {
  if (call.questionDotToken || !call.arguments.every(dataArgument)) {
    return false;
  }
  const target = call.expression;
  if (!ts.isPropertyAccessExpression(target) || ts.isOptionalChain(target)) {
    return false;
  }
  const owner = target.expression;
  return ts.isCallExpression(owner) ? simpleCall(owner) : safeReceiver(owner);
}

function inspect(method: ts.MethodDeclaration): "read" | "write" | null {
  const statements = method.body?.statements;
  if (
    statements?.length !== 1 ||
    method.asteriskToken ||
    ts.getDecorators(method)?.some((dec) => decoratorName(dec) !== "replayable") ||
    method.parameters.some((p) => !!p.initializer || !ts.isIdentifier(p.name))
  ) {
    return null;
  }
  const stmt = statements[0];
  if (!stmt || !ts.isReturnStatement(stmt) || !stmt.expression) {
    return null;
  }
  const returned = unwrapExpression(stmt.expression);
  const expr = ts.isAwaitExpression(returned)
    ? unwrapExpression(returned.expression)
    : returned;
  return ts.isCallExpression(expr) && simpleCall(expr) ? directQuery(expr) : null;
}

const cache = new WeakMap<ts.MethodDeclaration, "read" | "write" | null>();
export function inferQueryMethod(method: ts.MethodDeclaration): "read" | "write" | null {
  const known = cache.get(method);
  if (known !== undefined) {
    return known;
  }
  const result = inspect(method);
  cache.set(method, result);
  return result;
}
