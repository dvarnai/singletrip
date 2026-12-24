import ts from "typescript";
import { singleDeclaration } from "./local-bindings.ts";
import { receiverTypes, sessionFactories } from "./query-contracts.ts";
import {
  concreteClass,
  constructorClass,
  receiverField,
  thisClass,
} from "./receiver-class.ts";
import { resolveReference, resolveTypeOrigin } from "./relative-declarations.ts";
import type { DatabaseReceiver } from "./types/database-receiver.ts";
import type { ReceiverOrigin } from "./types/receiver-origin.ts";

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
  receiver: ReceiverOrigin | undefined,
  key: string,
  seen: Set<ts.Node>,
  isStatic = false,
): ReceiverOrigin | undefined {
  if (!receiver) {
    return undefined;
  }
  if (typeof receiver !== "string") {
    return fromBinding(receiverField(receiver, key, isStatic), seen);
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
  origin: string,
  args: readonly ts.TypeNode[] | undefined,
  seen: Set<ts.Node>,
): DatabaseReceiver | undefined {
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

function fromType(type: ts.TypeNode, seen: Set<ts.Node>): ReceiverOrigin | undefined {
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
      return property(fromType(type.objectType, seen), key.text, seen);
    }
  }
  if (ts.isTypeLiteralNode(type)) {
    return type;
  }
  if (!ts.isTypeReferenceNode(type) && !ts.isImportTypeNode(type)) {
    return undefined;
  }
  const origin = resolveTypeOrigin(type);
  if (typeof origin === "string") {
    return importedType(origin, type.typeArguments, seen);
  }
  if (origin && ts.isTypeAliasDeclaration(origin)) {
    return fromType(origin.type, seen);
  }
  return origin && ts.isInterfaceDeclaration(origin) ? origin : concreteClass(origin);
}

function fromBinding(
  decl: ts.Declaration | undefined,
  seen: Set<ts.Node>,
): ReceiverOrigin | undefined {
  if (!decl || seen.has(decl)) {
    return undefined;
  }
  seen.add(decl);
  if (ts.isParameter(decl) || ts.isPropertySignature(decl)) {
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
    if (ts.isIdentifier(key) || ts.isStringLiteral(key)) {
      return property(fromBinding(decl.parent.parent, seen), key.text, seen);
    }
  }
  return undefined;
}

function resolveReceiver(
  node: ts.Expression,
  seen: Set<ts.Node>,
): ReceiverOrigin | undefined {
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
  if (ts.isNewExpression(node)) {
    return constructorClass(node.expression);
  }
  if (node.kind === ts.SyntaxKind.ThisKeyword) {
    return thisClass(node);
  }
  if (ts.isCallExpression(node)) {
    const origin = resolveReference(node.expression);
    const kind = typeof origin === "string" ? sessionFactories.get(origin) : undefined;
    if (kind === "wrapRelational") {
      const first = node.arguments[0];
      return first && resolveReceiver(first, seen) === "managedSql"
        ? "managedRelational"
        : "relationalSession";
    }
    return kind;
  }
  if (ts.isPropertyAccessExpression(node)) {
    const owner = resolveReceiver(node.expression, seen);
    const isStatic =
      node.expression.kind === ts.SyntaxKind.ThisKeyword &&
      !!ts.findAncestor(
        node,
        (p) =>
          ts.isMethodDeclaration(p) &&
          p.parent === owner &&
          !!(ts.getCombinedModifierFlags(p) & ts.ModifierFlags.Static),
      );
    return property(owner, node.name.text, seen, isStatic);
  }
  return undefined;
}

// Both query and method checks inspect the same receiver. Sharing the walk
// also gives destructured dependencies and direct property access identical rules.
const receivers = new WeakMap<ts.Expression, ReceiverOrigin | null>();

function receiverOf(node: ts.Expression) {
  const cached = receivers.get(node);
  if (cached !== undefined) {
    return cached;
  }
  const result = resolveReceiver(node, new Set()) ?? null;
  receivers.set(node, result);
  return result;
}

export function databaseReceiver(node: ts.Expression): DatabaseReceiver | null {
  const result = receiverOf(node);
  return typeof result === "string" ? result : null;
}

export function instanceClass(node: ts.Expression) {
  const result = receiverOf(node);
  return result && typeof result !== "string" && ts.isClassDeclaration(result)
    ? result
    : undefined;
}
