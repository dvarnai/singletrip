import ts from "typescript";
import { declaration, isGlobal } from "./local-bindings.ts";
import { queryBuilders } from "./query-contracts.ts";
import { resolveNamedImport } from "./relative-declarations.ts";
import { hasMarker } from "./replay-annotations.ts";

function classOf(target: ts.Expression) {
  if (!ts.isIdentifier(target)) {
    return undefined;
  }
  const decl = declaration(target);
  if (!decl) {
    return undefined;
  }
  const value =
    ts.isImportSpecifier(decl) && !ts.isTypeOnlyImportDeclaration(decl)
      ? resolveNamedImport(decl, new Set())
      : decl;
  return value && typeof value !== "string" && ts.isClassDeclaration(value)
    ? value
    : undefined;
}

function baseOf(cls: ts.ClassDeclaration) {
  return cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
    ?.types[0]?.expression;
}

function marked(cls: ts.ClassDeclaration) {
  return hasMarker(cls, cls.getSourceFile(), "@singletrip-replayable");
}

export function isReplayableClass(node: ts.NewExpression): boolean {
  const cls = classOf(node.expression);
  if (
    !cls ||
    cls.getSourceFile().isDeclarationFile ||
    cls.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword)
  ) {
    return false;
  }
  if (marked(cls)) {
    return true;
  }
  // An empty, undecorated subclass inherits only the built-in constructor.
  const base = baseOf(cls);
  return (
    cls.members.length === 0 &&
    !ts.getDecorators(cls)?.length &&
    !!base &&
    ts.isIdentifier(base) &&
    base.text === "Error" &&
    isGlobal(base)
  );
}

function repositoryClass(target: ts.Expression) {
  if (!ts.isIdentifier(target)) {
    return undefined;
  }
  const variable = declaration(target);
  if (
    !variable ||
    !ts.isVariableDeclaration(variable) ||
    !ts.isVariableDeclarationList(variable.parent) ||
    !(variable.parent.flags & ts.NodeFlags.Const) ||
    !variable.initializer ||
    !ts.isNewExpression(variable.initializer)
  ) {
    return undefined;
  }
  return classOf(variable.initializer.expression);
}

// The marker audits the constructor and loader together. Only inherited
// read methods on a directly constructed instance can share that decision.
export function isAuditedLookup(node: ts.CallExpression): boolean {
  const target = node.expression;
  if (
    !ts.isPropertyAccessExpression(target) ||
    !["findById", "findByIds"].includes(target.name.text)
  ) {
    return false;
  }
  const cls = repositoryClass(target.expression);
  if (
    !cls ||
    !marked(cls) ||
    cls.members.some(
      (member) =>
        member.name &&
        (ts.isComputedPropertyName(member.name) ||
          ((ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) &&
            member.name.text === target.name.text)),
    )
  ) {
    return false;
  }
  const base = baseOf(cls);
  if (!base || !ts.isIdentifier(base)) {
    return false;
  }
  const binding = declaration(base);
  if (
    !binding ||
    !ts.isImportSpecifier(binding) ||
    ts.isTypeOnlyImportDeclaration(binding)
  ) {
    return false;
  }
  const origin = resolveNamedImport(binding, new Set());
  return typeof origin === "string" && queryBuilders.repositoryBases.includes(origin);
}
