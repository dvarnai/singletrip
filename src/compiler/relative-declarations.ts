import { fileURLToPath } from "node:url";
import ts from "typescript";
import { localBindings } from "./local-bindings.ts";

const dependencies = new WeakMap<ts.SourceFile, Map<string, ts.SourceFile | null>>();

function relativeSource(source: ts.SourceFile, path: string): ts.SourceFile | null {
  const files = dependencies.get(source) ?? new Map<string, ts.SourceFile | null>();
  dependencies.set(source, files);
  const resolved = ts.resolveModuleName(
    path,
    source.fileName.startsWith("file:")
      ? fileURLToPath(source.fileName)
      : source.fileName,
    {
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
    },
    ts.sys,
  ).resolvedModule;
  if (
    !resolved ||
    resolved.isExternalLibraryImport ||
    !/\.[cm]?tsx?$/iu.test(resolved.resolvedFileName)
  ) {
    return null;
  }
  const file = resolved.resolvedFileName;
  const cached = files.get(file);
  if (cached !== undefined) {
    return cached;
  }
  const text = ts.sys.readFile(file);
  const dependency =
    text === undefined
      ? null
      : ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  files.set(file, dependency);
  if (dependency) {
    dependencies.set(dependency, files);
  }
  return dependency;
}

// Follow only the requested relative declaration. A fresh transform owns a
// fresh cache, so changing a shared alias cannot leave a stale trusted type.
export function resolveExport(
  source: ts.SourceFile,
  path: string,
  name: string,
  seen: Set<ts.Node>,
): ts.Declaration | string | undefined {
  if (!/^\.{1,2}\//u.test(path)) {
    return path + ":" + name;
  }
  const target = relativeSource(source, path);
  if (!target) {
    return undefined;
  }
  const checker = localBindings(target);
  const moduleSymbol = checker.getSymbolAtLocation(target);
  if (!moduleSymbol) {
    return undefined;
  }
  const symbol = checker
    .getExportsOfModule(moduleSymbol)
    .find((entry) => entry.name === name);
  const decl = symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined;
  if (!decl || seen.has(decl)) {
    return undefined;
  }
  if (ts.isExportSpecifier(decl)) {
    seen.add(decl);
    const specifier = decl.parent.parent.moduleSpecifier;
    if (specifier && ts.isStringLiteral(specifier)) {
      return resolveExport(
        target,
        specifier.text,
        (decl.propertyName ?? decl.name).text,
        seen,
      );
    }
    const local = checker.getExportSpecifierLocalTargetSymbol(decl)?.declarations;
    if (local?.length === 1) {
      const first = local[0];
      return first && ts.isImportSpecifier(first)
        ? resolveNamedImport(first, seen)
        : first;
    }
    return undefined;
  }
  return decl;
}

export function resolveNamedImport(decl: ts.ImportSpecifier, seen: Set<ts.Node>) {
  const path = decl.parent.parent.parent.moduleSpecifier;
  if (!ts.isStringLiteral(path) || seen.has(decl)) {
    return undefined;
  }
  seen.add(decl);
  return resolveExport(
    decl.getSourceFile(),
    path.text,
    (decl.propertyName ?? decl.name).text,
    seen,
  );
}
