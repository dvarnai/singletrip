import ts from "typescript";
import { localBindings } from "./local-bindings.ts";
import { resolveExport, resolveNamedImport } from "./relative-declarations.ts";

function singleDeclaration(node: ts.Node): ts.Declaration | undefined {
  const declarations = localBindings(node.getSourceFile()).getSymbolAtLocation(
    node,
  )?.declarations;
  return declarations?.length === 1 ? declarations[0] : undefined;
}

function concreteClass(
  decl: ts.Declaration | string | undefined,
  seen: Set<ts.Node>,
): ts.ClassDeclaration | undefined {
  if (!decl || typeof decl === "string" || seen.has(decl)) {
    return undefined;
  }
  if (ts.isImportSpecifier(decl)) {
    return concreteClass(resolveNamedImport(decl, seen), seen);
  }
  if (ts.isTypeAliasDeclaration(decl)) {
    return classType(decl.type, seen);
  }
  if (
    !ts.isClassDeclaration(decl) ||
    decl.getSourceFile().isDeclarationFile ||
    decl.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.DeclareKeyword)
  ) {
    return undefined;
  }
  return decl;
}

function classType(
  type: ts.TypeNode | undefined,
  seen: Set<ts.Node>,
): ts.ClassDeclaration | undefined {
  if (!type || seen.has(type)) {
    return undefined;
  }
  seen.add(type);
  if (ts.isParenthesizedTypeNode(type)) {
    return classType(type.type, seen);
  }
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
    return concreteClass(singleDeclaration(type.typeName), seen);
  }
  if (
    ts.isImportTypeNode(type) &&
    !type.isTypeOf &&
    type.qualifier &&
    ts.isIdentifier(type.qualifier) &&
    ts.isLiteralTypeNode(type.argument) &&
    ts.isStringLiteral(type.argument.literal)
  ) {
    return concreteClass(
      resolveExport(
        type.getSourceFile(),
        type.argument.literal.text,
        type.qualifier.text,
        seen,
      ),
      seen,
    );
  }
  return undefined;
}

export function constructorClass(target: ts.Expression): ts.ClassDeclaration | undefined {
  if (!ts.isIdentifier(target)) {
    return undefined;
  }
  const decl = singleDeclaration(target);
  if (decl && ts.isImportSpecifier(decl) && ts.isTypeOnlyImportDeclaration(decl)) {
    return undefined;
  }
  return concreteClass(decl, new Set());
}

function fromBinding(
  decl: ts.Declaration | undefined,
  seen: Set<ts.Node>,
): ts.ClassDeclaration | undefined {
  if (!decl || seen.has(decl)) {
    return undefined;
  }
  seen.add(decl);
  if (ts.isParameter(decl)) {
    return classType(decl.type, seen);
  }
  if (ts.isPropertyDeclaration(decl)) {
    return decl.initializer
      ? instanceClass(decl.initializer, seen)
      : classType(decl.type, seen);
  }
  if (
    ts.isVariableDeclaration(decl) &&
    ts.isVariableDeclarationList(decl.parent) &&
    decl.parent.flags & ts.NodeFlags.Const &&
    decl.initializer
  ) {
    return instanceClass(decl.initializer, seen);
  }
  return undefined;
}

function thisClass(node: ts.Expression): ts.ClassDeclaration | undefined {
  const scope = ts.findAncestor(
    node,
    (p) =>
      ts.isClassLike(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      (ts.isMethodDeclaration(p) && !ts.isClassLike(p.parent)),
  );
  return scope && ts.isClassDeclaration(scope) ? scope : undefined;
}

export function instanceClass(
  expr: ts.Expression,
  seen = new Set<ts.Node>(),
): ts.ClassDeclaration | undefined {
  if (seen.has(expr)) {
    return undefined;
  }
  seen.add(expr);
  if (
    ts.isParenthesizedExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    return instanceClass(expr.expression, seen);
  }
  if (ts.isNewExpression(expr)) {
    return constructorClass(expr.expression);
  }
  if (ts.isIdentifier(expr)) {
    return fromBinding(singleDeclaration(expr), seen);
  }
  if (expr.kind === ts.SyntaxKind.ThisKeyword) {
    return thisClass(expr);
  }
  if (
    ts.isPropertyAccessExpression(expr) &&
    expr.expression.kind === ts.SyntaxKind.ThisKeyword &&
    thisClass(expr)
  ) {
    return fromBinding(singleDeclaration(expr.name), seen);
  }
  return undefined;
}
