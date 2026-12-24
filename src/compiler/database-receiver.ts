import ts from "typescript";
import { localBindings } from "./local-bindings.ts";
import { receiverTypes, sessionFactories } from "./query-contracts.ts";
import { resolveExport, resolveNamedImport } from "./relative-declarations.ts";
import type { DatabaseReceiver } from "./types/database-receiver.ts";

const clients = new Map<DatabaseReceiver, DatabaseReceiver>([
  ["sqlSession", "client"],
  ["clientSession", "client"],
  ["relationalSession", "relational"],
  ["poolSession", "pool"],
  ["builderSession", "builder"],
  ["boundRelationalSession", "relationalClient"],
]);

export function isSession(receiver: DatabaseReceiver | null): boolean {
  return receiver !== null && (receiver === "session" || clients.has(receiver));
}

function property(
  receiver: DatabaseReceiver | undefined,
  key: string,
): DatabaseReceiver | undefined {
  if (!receiver) {
    return undefined;
  }
  if (key === "db") {
    return clients.get(receiver);
  }
  if (key === "session" && receiver === "managedSql") {
    return "sqlSession";
  }
  if (key === "session" && receiver === "managedRelational") {
    return "relationalSession";
  }
  return undefined;
}

function importedType(
  origin: string | ts.Declaration | undefined,
  args: readonly ts.TypeNode[] | undefined,
  seen: Set<ts.Node>,
): DatabaseReceiver | undefined {
  if (!origin) {
    return undefined;
  }
  if (typeof origin !== "string") {
    return ts.isTypeAliasDeclaration(origin) ? fromType(origin.type, seen) : undefined;
  }
  const kind = receiverTypes.get(origin);
  if (kind !== "session" && kind !== "managed") {
    return kind;
  }
  const inner = args?.[0] && fromType(args[0], seen);
  if (kind === "managed") {
    if (inner === "sqlSession") {
      return "managedSql";
    }
    if (inner === "relationalSession") {
      return "managedRelational";
    }
    return undefined;
  }
  if (inner === "client") {
    return "clientSession";
  }
  if (inner === "pool") {
    return "poolSession";
  }
  if (inner === "builder") {
    return "builderSession";
  }
  if (inner === "relationalClient") {
    return "boundRelationalSession";
  }
  return "session";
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
    if (ts.isStringLiteral(key)) {
      return property(fromType(type.objectType, seen), key.text);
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
    return importedType(
      resolveExport(
        type.getSourceFile(),
        type.argument.literal.text,
        type.qualifier.text,
        seen,
      ),
      type.typeArguments,
      seen,
    );
  }
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) {
    return undefined;
  }
  const decl = singleDeclaration(type.typeName);
  if (decl && ts.isImportSpecifier(decl)) {
    return importedType(resolveNamedImport(decl, seen), type.typeArguments, seen);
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
      (ts.isParameter(container) || ts.isVariableDeclaration(container))
    ) {
      return property(fromBinding(container, seen), key.text);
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
      const origin = resolveNamedImport(fn, seen);
      const kind = typeof origin === "string" ? sessionFactories.get(origin) : undefined;
      if (kind === "wrapRelational") {
        const first = node.arguments[0];
        return first && resolveReceiver(first, seen) === "managedSql"
          ? "managedRelational"
          : "relationalSession";
      }
      return kind;
    }
  }
  if (ts.isPropertyAccessExpression(node)) {
    if (node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return fromBinding(singleDeclaration(node.name), seen);
    }
    return property(resolveReceiver(node.expression, seen), node.name.text);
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
