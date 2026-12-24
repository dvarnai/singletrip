import ts from "typescript";
import { declaration, isGlobal } from "./local-bindings.ts";
import { queryBuilders } from "./query-contracts.ts";
import { resolveNamedImport } from "./relative-declarations.ts";
import { hasMarker } from "./replay-marker.ts";
import { replayDecorator } from "./replay-decorators.ts";
import { constructorClass, instanceClass } from "./receiver-class.ts";
import type { ReplayContract } from "./types/replay-contract.ts";

function baseOf(cls: ts.ClassDeclaration) {
  return cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
    ?.types[0]?.expression;
}

function marked(cls: ts.ClassDeclaration) {
  return (
    replayDecorator(cls) === "replay" ||
    hasMarker(cls, cls.getSourceFile(), "@singletrip-replayable")
  );
}

export function isReplayableClass(node: ts.NewExpression): boolean {
  const cls = constructorClass(node.expression);
  if (!cls) {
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

function inheritedLookup(cls: ts.ClassDeclaration, name: string): boolean {
  if (!["findById", "findByIds"].includes(name) || !marked(cls)) {
    return false;
  }
  // The inherited plural lookup delegates to findById on this instance.
  if (
    name === "findByIds" &&
    cls.members.some((member) => matches(member, "findById", false))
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

function matches(member: ts.ClassElement, name: string, isStatic: boolean): boolean {
  const key = member.name;
  return (
    !!key &&
    !!(ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) === isStatic &&
    (ts.isComputedPropertyName(key) ||
      ((ts.isIdentifier(key) || ts.isPrivateIdentifier(key) || ts.isStringLiteral(key)) &&
        key.text === name))
  );
}

const calls = new WeakMap<ts.CallExpression, ReturnType<typeof resolveCall>>();

function resolveCall(node: ts.CallExpression): {
  readonly contract: ReplayContract | "read" | null;
  readonly method?: ts.MethodDeclaration;
} {
  const target = node.expression;
  if (!ts.isPropertyAccessExpression(target)) {
    return { contract: null };
  }
  const owner = target.expression;
  const direct = ts.isIdentifier(owner) ? constructorClass(owner) : undefined;
  const cls = direct ?? instanceClass(owner);
  if (!cls) {
    return { contract: null };
  }
  const isStatic =
    !!direct ||
    (owner.kind === ts.SyntaxKind.ThisKeyword &&
      !!ts.findAncestor(
        node,
        (p) =>
          ts.isMethodDeclaration(p) &&
          p.parent === cls &&
          !!(ts.getCombinedModifierFlags(p) & ts.ModifierFlags.Static),
      ));
  const members = cls.members.filter((member) =>
    matches(member, target.name.text, isStatic),
  );
  if (!members.length && !isStatic && inheritedLookup(cls, target.name.text)) {
    return { contract: "read" };
  }
  const method = members[0];
  if (
    members.length !== 1 ||
    !method ||
    !ts.isMethodDeclaration(method) ||
    !method.body ||
    ts.isComputedPropertyName(method.name)
  ) {
    return { contract: null };
  }
  return { method, contract: replayDecorator(method) };
}

export function methodContract(node: ts.CallExpression) {
  const cached = calls.get(node);
  if (cached) {
    return cached;
  }
  const result = resolveCall(node);
  calls.set(node, result);
  return result;
}
