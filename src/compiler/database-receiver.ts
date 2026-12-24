import ts from "typescript";
import type { ReceiverObject } from "./interfaces/receiver-object.ts";
import { isUnbound, singleDeclaration } from "./local-bindings.ts";
import {
  receiverTypes,
  repositorySessionArguments,
  sessionFactories,
} from "./query-contracts.ts";
import {
  concreteClass,
  constructorClass,
  receiverField,
  thisClass,
} from "./receiver-class.ts";
import {
  resolveReference,
  resolveTypeOrigin,
  resolveTypeReference,
} from "./relative-declarations.ts";
import type { DatabaseReceiver } from "./types/database-receiver.ts";
import type { ReceiverField } from "./types/receiver-field.ts";
import type { ReceiverOrigin } from "./types/receiver-origin.ts";

const noBindings: ReceiverObject["bindings"] = new Map();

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
    const field = objectField(receiver, key, isStatic, seen);
    if (!field) {
      return undefined;
    }
    return ts.isTypeNode(field.declaration)
      ? fromType(field.declaration, seen, field.bindings)
      : fromBinding(field.declaration, seen, field.bindings);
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

// A base that cannot be inspected might supply the same key. Resolve the
// field independently for each base and reject conflicts and cycles.
function objectField(
  owner: ReceiverObject,
  key: string,
  isStatic: boolean,
  seen: Set<ts.Node>,
): ReceiverField | null | undefined {
  const { declaration, bindings } = owner;
  const field = receiverField(declaration, key, isStatic);
  if (field !== undefined) {
    return field && { declaration: field, bindings };
  }
  if (ts.isTypeLiteralNode(declaration) || key.startsWith("#")) {
    return undefined;
  }
  if (seen.has(declaration)) {
    return null;
  }
  seen.add(declaration);
  const parents = declaration.heritageClauses?.find(
    (h) => h.token === ts.SyntaxKind.ExtendsKeyword,
  );
  let inherited: ReceiverField | undefined;
  for (const base of parents?.types ?? []) {
    const candidate = inheritedField(owner, base, key, isStatic, new Set(seen));
    // Two paths to the same inherited declaration are harmless when its type
    // bindings are also identical. Competing declarations remain ambiguous.
    if (
      candidate === null ||
      (candidate &&
        inherited &&
        (candidate.declaration !== inherited.declaration ||
          candidate.bindings !== inherited.bindings))
    ) {
      return null;
    }
    inherited ??= candidate;
  }
  return inherited;
}

function inheritedField(
  owner: ReceiverObject,
  base: ts.ExpressionWithTypeArguments,
  key: string,
  isStatic: boolean,
  branch: Set<ts.Node>,
): ReceiverField | null | undefined {
  const { declaration, bindings } = owner;
  // A published repository can expose its protected session through an
  // explicit generic argument. Local members (including accessors) win.
  const origin = ts.isClassDeclaration(declaration)
    ? resolveReference(base.expression)
    : undefined;
  if (key === "session" && !isStatic && typeof origin === "string") {
    const index = repositorySessionArguments.get(origin);
    const type = index === undefined ? undefined : base.typeArguments?.[index];
    return type ? { declaration: type, bindings } : null;
  }
  const parent = ts.isInterfaceDeclaration(declaration)
    ? namedType(base.expression, base.typeArguments, branch, bindings)
    : applyType(origin, base.typeArguments, branch, bindings);
  if (!parent || typeof parent === "string") {
    return null;
  }
  return objectField(parent, key, isStatic, branch);
}

function importedType(
  origin: string,
  args: readonly ts.TypeNode[] | undefined,
  seen: Set<ts.Node>,
  bindings: ReceiverObject["bindings"],
): DatabaseReceiver | undefined {
  const kind = receiverTypes.get(origin);
  if (kind !== "session" && kind !== "managed") {
    return kind;
  }
  const inner = args?.[0] && fromType(args[0], seen, bindings);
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

// Bind parameters by declaration identity. Two uses of Box<T> can resolve to
// different objects in the same expression. A constraint alone proves nothing.
function applyType(
  origin: ts.Declaration | string | undefined,
  args: readonly ts.TypeNode[] | undefined,
  seen: Set<ts.Node>,
  bindings: ReceiverObject["bindings"],
): ReceiverOrigin | undefined {
  if (!origin) {
    return undefined;
  }
  if (typeof origin === "string") {
    return importedType(origin, args, seen, bindings);
  }
  if (ts.isTypeParameterDeclaration(origin)) {
    return bindings.get(origin);
  }
  const declaration =
    ts.isTypeAliasDeclaration(origin) || ts.isInterfaceDeclaration(origin)
      ? origin
      : concreteClass(origin);
  if (!declaration) {
    return undefined;
  }
  if (declaration.typeParameters?.length) {
    const params = new Map(bindings);
    for (const [index, param] of declaration.typeParameters.entries()) {
      const supplied = args?.[index];
      const arg = supplied ?? param.default;
      params.set(
        param,
        arg && fromType(arg, new Set(seen), supplied ? bindings : params),
      );
    }
    bindings = params;
  }
  return ts.isTypeAliasDeclaration(declaration)
    ? fromType(declaration.type, seen, bindings)
    : { declaration, bindings };
}

function namedType(
  target: ts.Expression | ts.EntityName,
  args: readonly ts.TypeNode[] | undefined,
  seen: Set<ts.Node>,
  bindings: ReceiverObject["bindings"],
) {
  if (
    ts.isIdentifier(target) &&
    target.text === "Readonly" &&
    isUnbound(target) &&
    args?.length === 1 &&
    args[0]
  ) {
    return fromType(args[0], seen, bindings);
  }
  return applyType(resolveTypeReference(target), args, seen, bindings);
}

function fromType(
  type: ts.TypeNode,
  seen: Set<ts.Node>,
  bindings: ReceiverObject["bindings"],
): ReceiverOrigin | undefined {
  if (seen.has(type)) {
    return undefined;
  }
  seen.add(type);
  if (ts.isParenthesizedTypeNode(type)) {
    return fromType(type.type, seen, bindings);
  }
  if (ts.isIndexedAccessTypeNode(type) && ts.isLiteralTypeNode(type.indexType)) {
    const key = type.indexType.literal;
    if (ts.isStringLiteral(key)) {
      return property(fromType(type.objectType, seen, bindings), key.text, seen);
    }
  }
  if (ts.isTypeLiteralNode(type)) {
    return { declaration: type, bindings };
  }
  if (!ts.isTypeReferenceNode(type) && !ts.isImportTypeNode(type)) {
    return undefined;
  }
  return ts.isTypeReferenceNode(type)
    ? namedType(type.typeName, type.typeArguments, seen, bindings)
    : applyType(resolveTypeOrigin(type), type.typeArguments, seen, bindings);
}

function fromBinding(
  decl: ts.Declaration | undefined,
  seen: Set<ts.Node>,
  bindings: ReceiverObject["bindings"],
): ReceiverOrigin | undefined {
  if (!decl || seen.has(decl)) {
    return undefined;
  }
  seen.add(decl);
  if (ts.isParameter(decl) || ts.isPropertySignature(decl)) {
    // A caller can override a default argument. Its initializer alone cannot
    // authorize an otherwise untyped parameter.
    return decl.type && fromType(decl.type, seen, bindings);
  }
  if (ts.isPropertyDeclaration(decl)) {
    if (decl.initializer) {
      return resolveReceiver(decl.initializer, seen);
    }
    return decl.type && fromType(decl.type, seen, bindings);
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
      return property(fromBinding(decl.parent.parent, seen, bindings), key.text, seen);
    }
  }
  return undefined;
}

function access(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  seen: Set<ts.Node>,
): ReceiverOrigin | undefined {
  let key: string;
  if (ts.isPropertyAccessExpression(node)) {
    key = node.name.text;
  } else {
    const index = node.argumentExpression;
    if (!ts.isStringLiteralLike(index) || index.text.startsWith("#")) {
      return undefined;
    }
    key = index.text;
  }
  const owner = resolveReceiver(node.expression, seen);
  const isStatic =
    node.expression.kind === ts.SyntaxKind.ThisKeyword &&
    typeof owner === "object" &&
    !!ts.findAncestor(
      node,
      (p) =>
        (ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) &&
        p.parent === owner.declaration &&
        !!(ts.getCombinedModifierFlags(p) & ts.ModifierFlags.Static),
    );
  return property(owner, key, seen, isStatic);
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
    return fromBinding(singleDeclaration(node), seen, noBindings);
  }
  if (ts.isNewExpression(node) || node.kind === ts.SyntaxKind.ThisKeyword) {
    const declaration = ts.isNewExpression(node)
      ? constructorClass(node.expression)
      : thisClass(node);
    if (ts.isNewExpression(node) && node.typeArguments?.length) {
      return applyType(declaration, node.typeArguments, seen, noBindings);
    }
    return declaration && { declaration, bindings: noBindings };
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
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return access(node, seen);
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
  return result && typeof result !== "string" && ts.isClassDeclaration(result.declaration)
    ? result.declaration
    : undefined;
}
