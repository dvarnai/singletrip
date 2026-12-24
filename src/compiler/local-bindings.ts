import ts from "typescript";

// Bind each source in isolation. Only relative-declarations.ts follows a
// requested import, without loading a tsconfig, libraries or runtime modules.
const bindings = new WeakMap<ts.SourceFile, ts.TypeChecker>();

export function localBindings(source: ts.SourceFile): ts.TypeChecker {
  const cached = bindings.get(source);
  if (cached) {
    return cached;
  }
  const fileName = source.fileName;
  const program = ts.createProgram(
    [fileName],
    { noLib: true, noResolve: true, types: [], allowNonTsExtensions: true },
    {
      getSourceFile: () => source,
      getDefaultLibFileName: () => "",
      getCurrentDirectory: () => "",
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: () => false,
      readFile: () => undefined,
      writeFile: () => undefined,
    },
  );
  // TypeScript normalizes paths when binding. Preserve the caller's spelling
  // for diagnostics, including Windows paths and virtual module names.
  source.fileName = fileName;
  const checker = program.getTypeChecker();
  bindings.set(source, checker);
  return checker;
}

export function declaration(id: ts.Identifier): ts.Declaration | undefined {
  return localBindings(id.getSourceFile()).resolveName(
    id.text,
    id,
    ts.SymbolFlags.Value,
    false,
  )?.declarations?.[0];
}

export function isGlobal(id: ts.Identifier): boolean {
  return !declaration(id);
}

export function importedFrom(id: ts.Identifier, ...modules: string[]): boolean {
  const binding = declaration(id);
  if (
    !binding ||
    !ts.isImportSpecifier(binding) ||
    ts.isTypeOnlyImportDeclaration(binding)
  ) {
    return false;
  }
  const clause = binding.parent.parent;
  const name = binding.propertyName ?? binding.name;
  const specifier = clause.parent.moduleSpecifier;
  return (
    name.text === id.text &&
    ts.isStringLiteral(specifier) &&
    modules.includes(specifier.text)
  );
}
