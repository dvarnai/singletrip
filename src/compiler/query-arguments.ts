import ts from "typescript";
import {
  declaration,
  isUnbound,
  localBindings,
  singleDeclaration,
} from "./local-bindings.ts";
import { queryBuilders } from "./query-contracts.ts";
import { resolveReference, resolveTypeOrigin } from "./relative-declarations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

function arrayType(type: ts.TypeNode, seen: Set<ts.Node>): boolean {
  if (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type)) {
    return true;
  }
  if (
    ts.isParenthesizedTypeNode(type) ||
    (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword)
  ) {
    return arrayType(type.type, seen);
  }
  if (ts.isUnionTypeNode(type)) {
    return type.types.every(
      (part) =>
        part.kind === ts.SyntaxKind.UndefinedKeyword || arrayType(part, new Set(seen)),
    );
  }
  if (!ts.isTypeReferenceNode(type) || seen.has(type)) {
    return false;
  }
  seen.add(type);
  const name = type.typeName;
  if (
    ts.isIdentifier(name) &&
    ["Array", "ReadonlyArray"].includes(name.text) &&
    isUnbound(name)
  ) {
    return true;
  }
  const origin = resolveTypeOrigin(type);
  return (
    !!origin &&
    typeof origin !== "string" &&
    ts.isTypeAliasDeclaration(origin) &&
    arrayType(origin.type, seen)
  );
}

function binding(expr: ts.Expression) {
  if (ts.isIdentifier(expr) && ts.isShorthandPropertyAssignment(expr.parent)) {
    return declaration(expr);
  }
  const resolved = resolveReference(expr);
  if (resolved && typeof resolved !== "string") {
    return resolved;
  }
  return ts.isPropertyAccessExpression(expr) ? singleDeclaration(expr.name) : undefined;
}

function arrayValue(expression: ts.Expression, seen: Set<ts.Node>): boolean {
  const expr = unwrapExpression(expression);
  if (ts.isArrayLiteralExpression(expr)) {
    return true;
  }
  if (ts.isIdentifier(expr) && expr.text === "undefined" && isUnbound(expr)) {
    return true;
  }
  const source = binding(expr);
  if (!source || seen.has(source)) {
    return false;
  }
  seen.add(source);
  if (
    ts.isVariableDeclaration(source) &&
    source.initializer &&
    ts.isVariableDeclarationList(source.parent) &&
    source.parent.flags & ts.NodeFlags.Const
  ) {
    return arrayValue(source.initializer, seen);
  }
  return (
    (ts.isParameter(source) ||
      ts.isPropertyDeclaration(source) ||
      ts.isPropertySignature(source) ||
      ts.isVariableDeclaration(source)) &&
    !!source.type &&
    arrayType(source.type, seen)
  );
}

// The driver's second argument can be an array or a callback. Only positive
// evidence of an array permits automatic replay of that overload.
export function rawQueryArguments(call: ts.CallExpression): boolean {
  const params = call.arguments[1];
  return (
    call.arguments.length <= 2 &&
    !call.arguments.some(ts.isSpreadElement) &&
    (!params || arrayValue(params, new Set()))
  );
}

const factoryPositions = new Set([
  ...queryBuilders.builder.callbacks,
  ...queryBuilders.relational.callbacks,
  ...queryBuilders.relational.tableReads,
  "limit",
  "offset",
  "onConflict",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "executeTakeFirstOrThrow",
]);

function hiddenFactory(
  expr: ts.Expression,
  seen: Set<ts.Node>,
  inline: boolean,
): boolean {
  const value = unwrapExpression(expr);
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  // Direct callback bodies are visited by replay-safety.ts. Named callbacks
  // and callbacks stored inside external options do not receive that check.
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
    return !inline;
  }
  if (ts.isObjectLiteralExpression(value)) {
    return value.properties.some((prop) => hiddenMember(prop, seen, inline));
  }
  if (ts.isArrayLiteralExpression(value)) {
    return value.elements.some((item) => hiddenFactory(item, seen, inline));
  }
  if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value)) {
    return false;
  }
  const source = binding(value);
  if (
    source &&
    ts.isVariableDeclaration(source) &&
    source.initializer &&
    hiddenFactory(source.initializer, seen, false)
  ) {
    return true;
  }
  const type = localBindings(value.getSourceFile()).getTypeAtLocation(value);
  return (
    (type.isUnion() ? type.types : [type]).some(
      (part) => part.getCallSignatures().length > 0,
    ) ||
    (!!source && (ts.isFunctionDeclaration(source) || ts.isMethodDeclaration(source)))
  );
}

function hiddenMember(
  member: ts.ObjectLiteralElementLike,
  seen: Set<ts.Node>,
  inline: boolean,
): boolean {
  if (ts.isPropertyAssignment(member)) {
    return hiddenFactory(member.initializer, seen, inline);
  }
  if (ts.isShorthandPropertyAssignment(member)) {
    return hiddenFactory(member.name, seen, inline);
  }
  return ts.isSpreadAssignment(member)
    ? hiddenFactory(member.expression, seen, inline)
    : true;
}

export function hiddenQueryCallback(call: ts.CallExpression, name: string): boolean {
  return (
    factoryPositions.has(name) &&
    call.arguments.some((arg) => hiddenFactory(arg, new Set(), true))
  );
}
