import ts from "typescript";
import { resolveReference } from "./relative-declarations.ts";

export function concreteClass(decl: ts.Declaration | string | undefined) {
  if (
    !decl ||
    typeof decl === "string" ||
    !ts.isClassDeclaration(decl) ||
    decl.getSourceFile().isDeclarationFile ||
    decl.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.DeclareKeyword)
  ) {
    return undefined;
  }
  return decl;
}

export function constructorClass(target: ts.Expression) {
  return concreteClass(resolveReference(target));
}

export function thisClass(node: ts.Expression): ts.ClassDeclaration | undefined {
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

function matches(name: ts.DeclarationName | undefined, key: string) {
  return (
    name &&
    (ts.isComputedPropertyName(name) ||
      ((ts.isIdentifier(name) ||
        ts.isPrivateIdentifier(name) ||
        ts.isStringLiteral(name)) &&
        name.text === key))
  );
}

// Inspect data members only. An accessor, computed member, duplicate key or
// method declaration (null) must block lookup in a base type. Only a genuinely
// absent member (undefined) permits an inherited dependency.
export function receiverField(
  owner: ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeLiteralNode,
  key: string,
  isStatic: boolean,
) {
  const fields: ts.Declaration[] = [];
  for (const member of owner.members) {
    if (!isStatic && ts.isConstructorDeclaration(member)) {
      for (const p of member.parameters) {
        if (ts.isParameterPropertyDeclaration(p, member) && matches(p.name, key)) {
          fields.push(p);
        }
      }
    }
    if (
      matches(member.name, key) &&
      !!(ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) === isStatic
    ) {
      if (
        (!ts.isPropertyDeclaration(member) && !ts.isPropertySignature(member)) ||
        ts.isComputedPropertyName(member.name) ||
        ts.isAutoAccessorPropertyDeclaration(member)
      ) {
        return null;
      }
      fields.push(member);
    }
  }
  return fields.length > 1 ? null : fields[0];
}
