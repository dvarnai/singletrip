import ts from "typescript";
import { queryBuilders } from "./query-contracts.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

function staticSelector(expr: ts.Expression): boolean {
  const arg = unwrapExpression(expr);
  return (
    ts.isStringLiteralLike(arg) ||
    (ts.isArrayLiteralExpression(arg) && arg.elements.every(ts.isStringLiteralLike))
  );
}

// Several builder overloads accept a factory in place of a selection,
// predicate or assignment. Do not treat a callback identifier as data.
function plainArguments(name: string, args: readonly ts.Expression[]): boolean {
  if (name === "where" || name === "having") {
    return (
      args.length === 3 &&
      !!args[0] &&
      !!args[1] &&
      ts.isStringLiteralLike(args[0]) &&
      ts.isStringLiteralLike(args[1])
    );
  }
  if (name === "set" || name === "values") {
    const obj = args[0] && unwrapExpression(args[0]);
    return (
      args.length === 1 &&
      !!obj &&
      (ts.isObjectLiteralExpression(obj) ||
        (ts.isArrayLiteralExpression(obj) &&
          obj.elements.every(ts.isObjectLiteralExpression)))
    );
  }
  if (name === "limit" || name === "offset") {
    return args.length === 1;
  }
  if (name.endsWith("Join")) {
    return args.length >= 3 && args.every(ts.isStringLiteralLike);
  }
  return args.every(staticSelector);
}

export function safeBuilderQuery(call: ts.CallExpression): boolean {
  const end = call.expression;
  if (
    !ts.isPropertyAccessExpression(end) ||
    call.arguments.length ||
    !["execute", "executeTakeFirst"].includes(end.name.text)
  ) {
    return false;
  }
  let cursor = end.expression;
  while (ts.isCallExpression(cursor)) {
    const target = cursor.expression;
    if (
      !ts.isPropertyAccessExpression(target) ||
      !plainArguments(target.name.text, cursor.arguments)
    ) {
      return false;
    }
    if (!ts.isCallExpression(target.expression)) {
      return (
        queryBuilders.builder.reads.includes(target.name.text) ||
        queryBuilders.builder.writes.includes(target.name.text)
      );
    }
    cursor = target.expression;
  }
  return false;
}
