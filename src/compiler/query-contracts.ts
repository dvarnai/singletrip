import ts from "typescript";
import { declaration } from "./local-bindings.ts";
import contracts from "../../compiler-contracts.json" with { type: "json" };

// These are package and method names only. Resolving a contract must never
// load an application's runtime modules into the transformer.
function byExport<T extends string>(groups: Readonly<Record<T, readonly string[]>>) {
  const entries = new Map<string, T>();
  for (const kind of Object.keys(groups) as T[]) {
    for (const key of groups[kind]) {
      entries.set(key, kind);
    }
  }
  return entries;
}

export const receiverTypes = byExport(contracts.receivers);
export const sessionFactories = byExport(contracts.factories);
export const sqlExpressions = new Set(
  Object.entries(contracts.expressions).flatMap(([module, names]) =>
    names.map((name) => module + ":" + name),
  ),
);
export const sqlTags = new Set(contracts.tags);
export const queryBuilders = contracts;

export function importedOperator(
  target: ts.Expression,
  authorized: ReadonlySet<string>,
): boolean {
  if (!ts.isIdentifier(target)) {
    return false;
  }
  const decl = declaration(target);
  if (!decl || !ts.isImportSpecifier(decl) || ts.isTypeOnlyImportDeclaration(decl)) {
    return false;
  }
  const spec = decl.parent.parent.parent.moduleSpecifier;
  return (
    ts.isStringLiteral(spec) &&
    authorized.has(spec.text + ":" + (decl.propertyName ?? decl.name).text)
  );
}
