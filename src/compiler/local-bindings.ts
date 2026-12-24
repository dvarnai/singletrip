import ts from "typescript";

// Bind each source in isolation. Only the declaration resolver follows
// imports, without loading libraries or executing runtime modules.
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

export function singleDeclaration(node: ts.Node): ts.Declaration | undefined {
  const declarations = localBindings(node.getSourceFile()).getSymbolAtLocation(
    node,
  )?.declarations;
  return declarations?.length === 1 ? declarations[0] : undefined;
}

// A binding that exists but cannot be traced must not be mistaken for an
// ambient name. Include type-only imports as well as local declarations.
export function isUnbound(id: ts.Identifier): boolean {
  return !localBindings(id.getSourceFile()).getSymbolAtLocation(id)?.declarations?.length;
}

export function isGlobal(id: ts.Identifier): boolean {
  return !declaration(id);
}
