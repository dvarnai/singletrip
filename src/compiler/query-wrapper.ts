import ts from "typescript";
import { databaseReceiver } from "./database-receiver.ts";
import { directQuery, queryKind } from "./direct-query.ts";
import { QueryWrapperValues } from "./query-wrapper-values.ts";
import { decoratorName } from "./replay-decorators.ts";
import type { QueryWrapperValue } from "./types/query-wrapper-value.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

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

function simpleCall(call: ts.CallExpression, values: QueryWrapperValues): boolean {
  if (call.questionDotToken || !call.arguments.every((arg) => values.argument(arg))) {
    return false;
  }
  const target = call.expression;
  if (!ts.isPropertyAccessExpression(target) || ts.isOptionalChain(target)) {
    return false;
  }
  const owner = target.expression;
  if (ts.isCallExpression(owner)) {
    return simpleCall(owner, values);
  }
  if (target.name.text === "query") {
    // The second or third argument can be a driver callback. Its name alone
    // provides no evidence that invoking it during both passes is safe.
    const params = call.arguments[1];
    if (call.arguments.length > 2 || (params && values.inspect(params) !== "array")) {
      return false;
    }
  }
  return safeReceiver(owner);
}

export function directResultKind(call: ts.CallExpression): QueryWrapperValue {
  const target = call.expression;
  if (!ts.isPropertyAccessExpression(target) || target.name.text === "mutate") {
    return "opaque";
  }
  if (target.name.text === "query") {
    return "result";
  }
  return ["findFirst", "executeTakeFirst", "executeTakeFirstOrThrow"].includes(
    target.name.text,
  )
    ? "row"
    : "rows";
}

// Walk the entire method in order. A repository call occupies one position in
// the outer stage, so it must describe reads or one terminal write, never both.
function inspect(statements: readonly ts.Statement[]): {
  operation: "read" | "write";
  result: QueryWrapperValue;
} | null {
  const state: { operation: "read" | "write" | null } = { operation: null };
  const values = new QueryWrapperValues();
  const query = (call: ts.CallExpression): QueryWrapperValue | null => {
    if (!simpleCall(call, values)) {
      return null;
    }
    const result = directResultKind(call);
    let kind = directQuery(call);
    const sql = call.arguments[0];
    if (kind && result === "result" && sql) {
      kind = queryKind(values.literal(sql) ?? sql);
    }
    if (!kind || state.operation === "write" || (state.operation && kind === "write")) {
      return null;
    }
    state.operation = kind;
    return result;
  };

  for (const statement of statements) {
    if (
      ts.isReturnStatement(statement) &&
      statement === statements.at(-1) &&
      statement.expression
    ) {
      const expr = unwrapExpression(statement.expression);
      const result =
        ts.isCallExpression(expr) && directQuery(expr)
          ? query(expr)
          : values.inspect(expr, query);
      const { operation } = state;
      return result && result !== "input" && result !== "array" && operation
        ? { operation, result }
        : null;
    }
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    ) {
      return null;
    }
    for (const decl of statement.declarationList.declarations) {
      const value = decl.initializer && values.inspect(decl.initializer, query);
      if (!value || !values.declareBinding(decl.name, value, decl.initializer)) {
        return null;
      }
    }
  }
  return null;
}

const cache = new WeakMap<ts.MethodDeclaration, ReturnType<typeof inspect>>();
export function inferredMethod(method: ts.MethodDeclaration) {
  const known = cache.get(method);
  if (known !== undefined) {
    return known;
  }
  const result =
    method.body &&
    !method.asteriskToken &&
    !ts.getDecorators(method)?.some((dec) => decoratorName(dec) !== "replayable") &&
    method.parameters.every((p) => !p.initializer && ts.isIdentifier(p.name))
      ? inspect(method.body.statements)
      : null;
  cache.set(method, result);
  return result;
}

export function inferQueryMethod(method: ts.MethodDeclaration): "read" | "write" | null {
  return inferredMethod(method)?.operation ?? null;
}
