import ts from "typescript";
import { databaseReceiver, instanceClass } from "./database-receiver.ts";
import { localBindings } from "./local-bindings.ts";
import { constructorClass } from "./receiver-class.ts";
import { resolveReference } from "./relative-declarations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

// Local binding sees object literals and class instances defined in the same
// source. For imported classes, follow the concrete declaration and its bases.
function classGetter(owner: ts.Expression, key: string): boolean {
  const ctor = constructorClass(owner);
  let cls = ctor ?? instanceClass(owner);
  const seen = new Set<ts.ClassDeclaration>();
  while (cls && !seen.has(cls)) {
    seen.add(cls);
    const members = cls.members.filter((member) => {
      const name = member.name;
      return (
        name &&
        (ts.isIdentifier(name) ||
          ts.isPrivateIdentifier(name) ||
          ts.isStringLiteral(name)) &&
        name.text === key &&
        !!(ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) === !!ctor
      );
    });
    if (members.length) {
      return members.some(ts.isGetAccessorDeclaration);
    }
    const base = cls.heritageClauses?.find(
      (h) => h.token === ts.SyntaxKind.ExtendsKeyword,
    )?.types[0]?.expression;
    cls = base && constructorClass(base);
  }
  return false;
}

function declaredGetter(owner: ts.Expression, key: string): boolean {
  const checker = localBindings(owner.getSourceFile());
  const field = checker.getPropertyOfType(checker.getTypeAtLocation(owner), key);
  return (
    !!field?.declarations?.some(ts.isGetAccessorDeclaration) || classGetter(owner, key)
  );
}

function visibleInitializer(input: ts.Expression): ts.Expression {
  let expr = unwrapExpression(input);
  const seen = new Set<ts.Node>();
  while (ts.isIdentifier(expr) && !seen.has(expr)) {
    seen.add(expr);
    const binding = resolveReference(expr);
    if (
      !binding ||
      typeof binding === "string" ||
      !ts.isVariableDeclaration(binding) ||
      !ts.isVariableDeclarationList(binding.parent) ||
      !(binding.parent.flags & ts.NodeFlags.Const) ||
      !binding.initializer ||
      !ts.isIdentifier(binding.name)
    ) {
      break;
    }
    expr = unwrapExpression(binding.initializer);
  }
  return expr;
}

function getterAt(expr: ts.Expression, key: string): boolean {
  const owner = unwrapExpression(expr);
  if (declaredGetter(owner, key)) {
    return true;
  }
  // A structural annotation or cast can hide the actual getter on a local
  // object literal, even when the initializer is available.
  const value = visibleInitializer(owner);
  return value !== owner && declaredGetter(value, key);
}

// Object spread copies enumerable own properties. Prototype getters do not
// run during this copy, so restrict this check to visible object literals.
function copiesGetter(input: ts.Expression): boolean {
  const expr = visibleInitializer(input);
  return (
    ts.isObjectLiteralExpression(expr) &&
    expr.properties.some(ts.isGetAccessorDeclaration)
  );
}

function configurationGetter(call: ts.CallExpression): boolean {
  const target = call.expression;
  const input = call.arguments[0];
  if (!input || !ts.isPropertyAccessExpression(target) || target.name.text !== "query") {
    return false;
  }
  const receiver = databaseReceiver(target.expression);
  return (receiver === "client" || receiver === "pool") && copiesGetter(input);
}

function destructuresGetter(pattern: ts.ObjectBindingPattern, owner: ts.Expression) {
  return pattern.elements.some((element) => {
    const key = element.propertyName ?? element.name;
    if (element.dotDotDotToken) {
      return copiesGetter(owner);
    }
    return (
      (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && getterAt(owner, key.text)
    );
  });
}

export function readsGetter(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    return getterAt(node.expression, node.name.text);
  }
  if (ts.isElementAccessExpression(node)) {
    const index = visibleInitializer(node.argumentExpression);
    return (
      (ts.isStringLiteralLike(index) || ts.isNumericLiteral(index)) &&
      getterAt(node.expression, index.text)
    );
  }
  if (
    ts.isVariableDeclaration(node) &&
    node.initializer &&
    ts.isObjectBindingPattern(node.name)
  ) {
    return destructuresGetter(node.name, node.initializer);
  }
  if (ts.isSpreadAssignment(node)) {
    return copiesGetter(node.expression);
  }
  return ts.isCallExpression(node) && configurationGetter(node);
}

export function firstGetterRead(node: ts.Node): ts.Node | undefined {
  if (ts.isTypeNode(node)) {
    return undefined;
  }
  return readsGetter(node) ? node : ts.forEachChild(node, firstGetterRead);
}
