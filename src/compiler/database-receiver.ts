import ts from "typescript";
import { localBindings } from "./local-bindings.ts";
import type { DatabaseReceiver } from "./types/database-receiver.ts";

// Only the imported declaration establishes the contract. A local interface,
// unrelated alias or similarly named variable is not evidence of interception.
const contracts = new Map<string, DatabaseReceiver>([
  ["singletrip/pg:PgSingleTripSession", "pg-session"],
  ["singletrip/pg:SingleTripPgClient", "pg"],
  ["singletrip/drizzle:DrizzlePgSession", "drizzle-session"],
  ["kysely:Kysely", "kysely"],
]);
const factories = new Map<string, DatabaseReceiver>([
  ["singletrip/pg:createPgSession", "pg-session"],
  ["singletrip/drizzle:createDrizzlePgSession", "drizzle-session"],
  ["singletrip/drizzle:withDrizzle", "drizzle-session"],
]);

function fromImport(
  binding: ts.ImportSpecifier,
  entries: ReadonlyMap<string, DatabaseReceiver>,
) {
  const source = binding.parent.parent.parent.moduleSpecifier;
  const name = binding.propertyName ?? binding.name;
  return ts.isStringLiteral(source)
    ? entries.get(source.text + ":" + name.text)
    : undefined;
}

function databaseOf(session: DatabaseReceiver | undefined): DatabaseReceiver | undefined {
  if (session === "pg-session") {
    return "pg";
  }
  if (session === "drizzle-session") {
    return "drizzle";
  }
  return undefined;
}

function singleDeclaration(node: ts.Node) {
  const declarations = localBindings(node.getSourceFile()).getSymbolAtLocation(
    node,
  )?.declarations;
  return declarations?.length === 1 ? declarations[0] : undefined;
}

function fromType(type: ts.TypeNode, seen: Set<ts.Node>): DatabaseReceiver | undefined {
  if (seen.has(type)) {
    return undefined;
  }
  seen.add(type);
  if (ts.isParenthesizedTypeNode(type)) {
    return fromType(type.type, seen);
  }
  if (ts.isIndexedAccessTypeNode(type) && ts.isLiteralTypeNode(type.indexType)) {
    const key = type.indexType.literal;
    if (ts.isStringLiteral(key) && key.text === "db") {
      return databaseOf(fromType(type.objectType, seen));
    }
  }
  if (
    ts.isImportTypeNode(type) &&
    !type.isTypeOf &&
    type.qualifier &&
    ts.isIdentifier(type.qualifier) &&
    ts.isLiteralTypeNode(type.argument) &&
    ts.isStringLiteral(type.argument.literal)
  ) {
    return contracts.get(type.argument.literal.text + ":" + type.qualifier.text);
  }
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) {
    return undefined;
  }
  const decl = singleDeclaration(type.typeName);
  if (decl && ts.isImportSpecifier(decl)) {
    return fromImport(decl, contracts);
  }
  if (decl && ts.isTypeAliasDeclaration(decl)) {
    return fromType(decl.type, seen);
  }
  return undefined;
}

function fromBinding(
  decl: ts.Declaration | undefined,
  seen: Set<ts.Node>,
): DatabaseReceiver | undefined {
  if (!decl) {
    return undefined;
  }
  if (ts.isParameter(decl)) {
    // A caller can override a default argument. Its initializer alone cannot
    // authorize an otherwise untyped parameter.
    return decl.type && fromType(decl.type, seen);
  }
  if (ts.isPropertyDeclaration(decl)) {
    if (decl.initializer) {
      return resolveReceiver(decl.initializer, seen);
    }
    return decl.type && fromType(decl.type, seen);
  }
  if (
    ts.isVariableDeclaration(decl) &&
    ts.isVariableDeclarationList(decl.parent) &&
    decl.parent.flags & ts.NodeFlags.Const &&
    decl.initializer
  ) {
    return resolveReceiver(decl.initializer, seen);
  }
  if (
    ts.isBindingElement(decl) &&
    ts.isObjectBindingPattern(decl.parent) &&
    !decl.initializer &&
    !decl.dotDotDotToken
  ) {
    const key = decl.propertyName ?? decl.name;
    const container = decl.parent.parent;
    if (
      ts.isIdentifier(key) &&
      key.text === "db" &&
      (ts.isParameter(container) || ts.isVariableDeclaration(container))
    ) {
      return databaseOf(fromBinding(container, seen));
    }
  }
  return undefined;
}

function resolveReceiver(
  node: ts.Expression,
  seen: Set<ts.Node>,
): DatabaseReceiver | undefined {
  if (seen.has(node)) {
    return undefined;
  }
  seen.add(node);
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return resolveReceiver(node.expression, seen);
  }
  if (ts.isIdentifier(node)) {
    return fromBinding(singleDeclaration(node), seen);
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const fn = singleDeclaration(node.expression);
    if (fn && ts.isImportSpecifier(fn) && !ts.isTypeOnlyImportDeclaration(fn)) {
      return fromImport(fn, factories);
    }
  }
  if (ts.isPropertyAccessExpression(node)) {
    if (node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return fromBinding(singleDeclaration(node.name), seen);
    }
    if (node.name.text === "db") {
      return databaseOf(resolveReceiver(node.expression, seen));
    }
  }
  return undefined;
}

const receivers = new WeakMap<ts.Expression, DatabaseReceiver | null>();

export function databaseReceiver(node: ts.Expression): DatabaseReceiver | null {
  const cached = receivers.get(node);
  if (cached !== undefined) {
    return cached;
  }
  const result = resolveReceiver(node, new Set()) ?? null;
  receivers.set(node, result);
  return result;
}
