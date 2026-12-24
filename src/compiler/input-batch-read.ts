import ts from "typescript";
import { isPlainBranchRead } from "../core/sql-intent.ts";
import { databaseReceiver } from "./database-receiver.ts";
import { directQuery } from "./direct-query.ts";
import { scalarLiteral } from "./input-batch-values.ts";
import { declaration } from "./local-bindings.ts";
import { inferredMethod } from "./query-wrapper.ts";
import { methodContract } from "./replay-classes.ts";
import { resolveReference } from "./relative-declarations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import { firstGetterRead } from "./visible-getter.ts";

function plainReceiver(input: ts.Expression): boolean {
  let base = input;
  while (ts.isPropertyAccessExpression(base) && !ts.isOptionalChain(base)) {
    base = base.expression;
  }
  return ts.isIdentifier(base) || base.kind === ts.SyntaxKind.ThisKeyword;
}

function directInput(node: ts.Expression, item: ts.Declaration): boolean {
  const ref = unwrapExpression(node);
  return ts.isIdentifier(ref) && declaration(ref) === item;
}

// Driver configuration objects can install custom parsers and callbacks.
// Only accept plain text and immutable aliases of that text.
function simpleSelect(sql: ts.Expression): boolean {
  const seen = new Set<ts.Node>();
  while (ts.isIdentifier(sql)) {
    const binding = resolveReference(sql);
    if (
      !binding ||
      typeof binding === "string" ||
      seen.has(binding) ||
      !ts.isVariableDeclaration(binding) ||
      !ts.isVariableDeclarationList(binding.parent) ||
      !(binding.parent.flags & ts.NodeFlags.Const) ||
      !binding.initializer
    ) {
      return false;
    }
    seen.add(binding);
    sql = unwrapExpression(binding.initializer);
  }
  return ts.isStringLiteralLike(sql) && isPlainBranchRead(sql.text);
}

function rawLookup(call: ts.CallExpression, item: ts.Declaration): boolean {
  const target = call.expression;
  const text = call.arguments[0];
  const args = call.arguments[1];
  if (
    !ts.isPropertyAccessExpression(target) ||
    ts.isOptionalChain(target) ||
    target.name.text !== "query" ||
    !plainReceiver(target.expression) ||
    databaseReceiver(target.expression) !== "client" ||
    directQuery(call) !== "read" ||
    !text ||
    !args ||
    !ts.isArrayLiteralExpression(args)
  ) {
    return false;
  }
  return (
    simpleSelect(text) &&
    args.elements.some((arg) => directInput(arg, item)) &&
    args.elements.every((arg) => directInput(arg, item) || scalarLiteral(arg))
  );
}

function singleRead(
  method: ts.MethodDeclaration,
  item: ts.ParameterDeclaration,
): boolean {
  if (!method.body || inferredMethod(method)?.operation !== "read") {
    return false;
  }
  const calls: ts.CallExpression[] = [];
  function collect(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      calls.push(node);
    }
    ts.forEachChild(node, collect);
  }
  collect(method.body);
  const [query] = calls;
  return calls.length === 1 && !!query && rawLookup(query, item);
}

/** Automatic inference alone is insufficient here: each iteration must
 * perform exactly one inspectable, non-locking read with a stable argument. */
export function isBatchRead(call: ts.CallExpression, item: ts.Declaration): boolean {
  const target = call.expression;
  if (
    ts.isOptionalChain(call) ||
    !ts.isPropertyAccessExpression(target) ||
    ts.isOptionalChain(target) ||
    !plainReceiver(target.expression) ||
    firstGetterRead(call)
  ) {
    return false;
  }
  if (directQuery(call)) {
    return rawLookup(call, item);
  }
  const arg = call.arguments[0];
  if (!arg || call.arguments.length !== 1 || !directInput(arg, item)) {
    return false;
  }
  const { method, contract } = methodContract(call);
  const param = method?.parameters[0];
  return (
    !!method &&
    !!param &&
    !param.dotDotDotToken &&
    method.parameters.length === 1 &&
    contract !== "barrier" &&
    contract !== "write" &&
    singleRead(method, param)
  );
}
