import ts from "typescript";
import { databaseOperation, unwrapExpression } from "./database-operation.ts";

// Resolve lexical bindings once per transformed file. Never load a tsconfig,
// libraries or the application's dependencies during a bundler transform.
const bindings = new WeakMap<ts.SourceFile, ts.TypeChecker>();

function localBindings(source: ts.SourceFile): ts.TypeChecker {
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

function declaration(id: ts.Identifier): ts.Declaration | undefined {
  return localBindings(id.getSourceFile()).resolveName(
    id.text,
    id,
    ts.SymbolFlags.Value,
    true,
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

export function isMemoizedCall(node: ts.CallExpression): boolean {
  const target = node.expression;
  if (ts.isIdentifier(target)) {
    if (target.text === "generateUuidV7") {
      const binding = declaration(target);
      return !binding || (ts.isImportSpecifier(binding) && !binding.propertyName);
    }
    return (
      target.text === "randomUUID" &&
      (isGlobal(target) || importedFrom(target, "crypto", "node:crypto"))
    );
  }
  if (!ts.isPropertyAccessExpression(target) || !ts.isIdentifier(target.expression)) {
    return false;
  }
  const owner = target.expression;
  return (
    ((owner.text === "Date" && target.name.text === "now") ||
      (owner.text === "crypto" && target.name.text === "randomUUID")) &&
    isGlobal(owner)
  );
}

export function isCurrentDate(node: ts.NewExpression): boolean {
  return (
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Date" &&
    !node.arguments?.length &&
    isGlobal(node.expression)
  );
}

export function isCollectionProjection(node: ts.CallExpression): boolean {
  let receiver: ts.Expression = node;
  while (ts.isCallExpression(receiver)) {
    const target = receiver.expression;
    const callback = receiver.arguments[0];
    if (
      !ts.isPropertyAccessExpression(target) ||
      (target.name.text !== "map" && target.name.text !== "filter") ||
      !callback ||
      !ts.isArrowFunction(callback)
    ) {
      return false;
    }
    receiver = unwrapExpression(target.expression);
  }
  if (ts.isArrayLiteralExpression(receiver)) {
    return true;
  }
  if (!ts.isIdentifier(receiver)) {
    return false;
  }
  const binding = declaration(receiver);
  if (
    !binding ||
    !ts.isVariableDeclaration(binding) ||
    !binding.initializer ||
    !ts.isVariableDeclarationList(binding.parent) ||
    !(binding.parent.flags & ts.NodeFlags.Const)
  ) {
    return false;
  }
  const init = unwrapExpression(binding.initializer);
  if (!ts.isAwaitExpression(init)) {
    return ts.isArrayLiteralExpression(init);
  }
  const query = unwrapExpression(init.expression);
  return ts.isCallExpression(query) && databaseOperation(query) !== null;
}
