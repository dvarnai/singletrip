import type ts from "typescript";
import { resolveReference } from "./relative-declarations.ts";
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
export const repositorySessionArguments = new Map(
  Object.entries(contracts.repositorySessionArguments),
);
export const readConfigs = new Set(contracts.readConfigs);
export const sqlExpressions = new Set([
  ...contracts.writeConfigs,
  ...readConfigs,
  ...Object.entries(contracts.expressions).flatMap(([module, names]) =>
    names.map((name) => module + ":" + name),
  ),
]);
export const sqlTags = new Set(contracts.tags);
export const queryBuilders = contracts;

export function importedOperator(
  target: ts.Expression,
  authorized: ReadonlySet<string>,
): boolean {
  const origin = resolveReference(target);
  return typeof origin === "string" && authorized.has(origin);
}
