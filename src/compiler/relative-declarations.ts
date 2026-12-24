import ts from "typescript";
import { localBindings, singleDeclaration } from "./local-bindings.ts";
import { projectSource } from "./project-sources.ts";

function splitName(target: ts.EntityName): string[] {
  return ts.isIdentifier(target)
    ? [target.text]
    : [...splitName(target.left), target.right.text];
}

// Each lookup follows just the requested name. The binder supplies explicit
// exports and local aliases. We resolve stars ourselves because binding a file
// with noResolve deliberately leaves all of its imported modules unresolved.
class ReferenceResolver {
  private readonly aliases = new Set<ts.Declaration>();
  private readonly stars = new Map<ts.SourceFile, Set<string>>();

  private readonly typesAllowed: boolean;

  public constructor(typesAllowed: boolean) {
    this.typesAllowed = typesAllowed;
  }

  public lookup(target: ts.Expression | ts.EntityName, names: string[] = []) {
    while (ts.isPropertyAccessExpression(target) || ts.isQualifiedName(target)) {
      if (ts.isQualifiedName(target)) {
        names.unshift(target.right.text);
        target = target.left;
      } else {
        names.unshift(target.name.text);
        target = target.expression;
      }
    }
    if (!ts.isIdentifier(target)) {
      return undefined;
    }
    const binding = singleDeclaration(target);
    return binding && this.follow(binding, names);
  }

  public module(spec: ts.Expression | undefined, names: string[]) {
    if (!spec || !ts.isStringLiteral(spec) || names.length === 0) {
      return null;
    }
    const source = projectSource(spec.getSourceFile(), spec.text);
    if (typeof source === "string") {
      const [name] = names;
      return name && names.length === 1 && !name.includes(":")
        ? source + ":" + name
        : null;
    }
    return source && this.member(source, names);
  }

  private member(source: ts.SourceFile, names: string[]) {
    const [name, ...tail] = names;
    if (!name) {
      return null;
    }
    const symbol = localBindings(source).getSymbolAtLocation(source);
    const explicit = symbol?.exports?.get(ts.escapeLeadingUnderscores(name));
    if (explicit) {
      const decl =
        explicit.declarations?.length === 1 ? explicit.declarations[0] : undefined;
      return decl ? this.follow(decl, tail) : null;
    }
    if (name === "default") {
      return undefined;
    }
    return this.starExports(source, names);
  }

  // Missing (undefined) is harmless in a star branch. An ambiguous or
  // unreadable branch (null) cannot be superseded by another star.
  private starExports(
    source: ts.SourceFile,
    names: string[],
  ): ts.Declaration | string | null | undefined {
    const key = JSON.stringify(names);
    const visited = this.stars.get(source) ?? new Set<string>();
    if (visited.has(key)) {
      return undefined;
    }
    visited.add(key);
    this.stars.set(source, visited);
    let result: ts.Declaration | string | undefined;
    for (const stmt of source.statements) {
      if (
        !ts.isExportDeclaration(stmt) ||
        stmt.exportClause ||
        (stmt.isTypeOnly && !this.typesAllowed)
      ) {
        continue;
      }
      const candidate = this.module(stmt.moduleSpecifier, names);
      if (candidate === null || (result && candidate && candidate !== result)) {
        return null;
      }
      result ??= candidate;
    }
    return result;
  }

  private follow(
    decl: ts.Declaration,
    names: string[],
  ): ts.Declaration | string | null | undefined {
    if (
      this.aliases.has(decl) ||
      (!this.typesAllowed && ts.isTypeOnlyImportOrExportDeclaration(decl))
    ) {
      return undefined;
    }
    this.aliases.add(decl);
    try {
      return this.binding(decl, names);
    } finally {
      this.aliases.delete(decl);
    }
  }

  private binding(
    decl: ts.Declaration,
    names: string[],
  ): ts.Declaration | string | null | undefined {
    if (ts.isImportSpecifier(decl)) {
      return this.module(decl.parent.parent.parent.moduleSpecifier, [
        (decl.propertyName ?? decl.name).text,
        ...names,
      ]);
    }
    if (ts.isImportClause(decl)) {
      return this.module(decl.parent.moduleSpecifier, ["default", ...names]);
    }
    if (ts.isNamespaceImport(decl)) {
      return this.module(decl.parent.parent.moduleSpecifier, names);
    }
    if (ts.isNamespaceExport(decl)) {
      return this.module(decl.parent.moduleSpecifier, names);
    }
    if (ts.isExportAssignment(decl)) {
      return this.lookup(decl.expression, names);
    }
    if (ts.isExportSpecifier(decl)) {
      const spec = decl.parent.parent.moduleSpecifier;
      if (spec) {
        return this.module(spec, [(decl.propertyName ?? decl.name).text, ...names]);
      }
      const local = localBindings(
        decl.getSourceFile(),
      ).getExportSpecifierLocalTargetSymbol(decl)?.declarations;
      return local?.length === 1 && local[0] ? this.follow(local[0], names) : null;
    }
    return names.length === 0 ? decl : null;
  }
}

const references = new WeakMap<
  ts.Expression | ts.EntityName,
  ts.Declaration | string | null
>();

export function resolveReference(target: ts.Expression | ts.EntityName) {
  const cached = references.get(target);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const result = new ReferenceResolver(false).lookup(target);
  references.set(target, result ?? null);
  return result ?? undefined;
}

export function resolveTypeReference(target: ts.Expression | ts.EntityName) {
  return new ReferenceResolver(true).lookup(target) ?? undefined;
}

export function resolveTypeOrigin(node: ts.TypeReferenceNode | ts.ImportTypeNode) {
  if (ts.isTypeReferenceNode(node)) {
    return resolveTypeReference(node.typeName);
  }
  if (node.isTypeOf || !node.qualifier || !ts.isLiteralTypeNode(node.argument)) {
    return undefined;
  }
  return (
    new ReferenceResolver(true).module(
      node.argument.literal,
      splitName(node.qualifier),
    ) ?? undefined
  );
}
