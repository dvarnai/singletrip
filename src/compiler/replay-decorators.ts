import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import { declaration } from "./local-bindings.ts";
import { resolveNamedImport } from "./relative-declarations.ts";
import type { ReplayContract } from "./types/replay-contract.ts";

function decoratorOrigin(target: ts.Expression): string | undefined {
  if (ts.isIdentifier(target)) {
    const binding = declaration(target);
    if (
      !binding ||
      !ts.isImportSpecifier(binding) ||
      ts.isTypeOnlyImportDeclaration(binding)
    ) {
      return undefined;
    }
    const origin = resolveNamedImport(binding, new Set());
    return typeof origin === "string" ? origin : undefined;
  }
  if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)) {
    const binding = declaration(target.expression);
    if (
      binding &&
      ts.isNamespaceImport(binding) &&
      !ts.isTypeOnlyImportDeclaration(binding)
    ) {
      const specifier = binding.parent.parent.moduleSpecifier;
      if (ts.isStringLiteral(specifier)) {
        return specifier.text + ":" + target.name.text;
      }
    }
  }
  return undefined;
}

export function decoratorName(dec: ts.Decorator): string | undefined {
  const expr = dec.expression;
  const target = ts.isCallExpression(expr) ? expr.expression : expr;
  const origin = decoratorOrigin(target);
  return origin?.startsWith("singletrip:")
    ? origin.slice("singletrip:".length)
    : undefined;
}

function invalid(dec: ts.Decorator, reason: string): never {
  const source = dec.getSourceFile();
  const line = source.getLineAndCharacterOfPosition(dec.getStart(source)).line + 1;
  throw new UnfusableBarrierError(source.fileName + ":" + String(line), reason);
}

function parseContract(dec: ts.Decorator): ReplayContract | null {
  const name = decoratorName(dec);
  if (name !== "replayable" && name !== "barrier") {
    return null;
  }
  const args = ts.isCallExpression(dec.expression) ? dec.expression.arguments : [];
  if (name === "barrier") {
    if (args.length || !ts.isMethodDeclaration(dec.parent)) {
      invalid(dec, "Use @barrier on a method without decorator arguments.");
    }
    return "barrier";
  }
  if (!args.length) {
    return "replay";
  }
  return writesOption(dec, args);
}

function writesOption(dec: ts.Decorator, args: readonly ts.Expression[]): ReplayContract {
  const arg = args[0];
  const prop =
    arg && ts.isObjectLiteralExpression(arg) && arg.properties.length === 1
      ? arg.properties[0]
      : undefined;
  if (
    args.length !== 1 ||
    !ts.isMethodDeclaration(dec.parent) ||
    !prop ||
    !ts.isPropertyAssignment(prop) ||
    !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ||
    prop.name.text !== "writes" ||
    !(
      prop.initializer.kind === ts.SyntaxKind.TrueKeyword ||
      prop.initializer.kind === ts.SyntaxKind.FalseKeyword
    )
  ) {
    invalid(
      dec,
      "Use @replayable or @replayable({ writes: true }) on a method. The writes option must be a boolean literal.",
    );
  }
  return prop.initializer.kind === ts.SyntaxKind.TrueKeyword ? "write" : "replay";
}

export function replayDecorator(
  node: ts.ClassDeclaration | ts.MethodDeclaration,
): ReplayContract | null {
  let kind: ReplayContract | null = null;
  for (const dec of ts.getDecorators(node) ?? []) {
    const value = parseContract(dec);
    if (!value) {
      continue;
    }
    if (kind) {
      invalid(dec, "Declare only one @replayable or @barrier contract on a declaration.");
    }
    kind = value;
  }
  return kind;
}

// A decorator-only dependency still needs TypeScript lowering in the Node hook.
export function hasContractDecorators(code: string, fileName: string): boolean {
  if (!code.includes("@")) {
    return false;
  }
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): boolean {
    if (ts.isDecorator(node)) {
      const name = decoratorName(node);
      return name === "replayable" || name === "barrier";
    }
    return !!ts.forEachChild(node, visit);
  }
  return visit(source);
}

export function parseFusedDecoratorMaxStages(
  node: ts.ClassDeclaration | ts.MethodDeclaration,
): number | null {
  for (const dec of ts.getDecorators(node) ?? []) {
    const expr = dec.expression;
    const target = ts.isCallExpression(expr) ? expr.expression : expr;
    const name = decoratorName(dec);
    if (
      name !== "fused" &&
      (name || !ts.isIdentifier(target) || target.text !== "fused")
    ) {
      continue;
    }
    const arg = ts.isCallExpression(expr) ? expr.arguments[0] : undefined;
    if (arg && ts.isObjectLiteralExpression(arg)) {
      for (const prop of arg.properties) {
        if (
          ts.isPropertyAssignment(prop) &&
          ts.isIdentifier(prop.name) &&
          prop.name.text === "maxStages" &&
          ts.isNumericLiteral(prop.initializer)
        ) {
          return Number(prop.initializer.text);
        }
      }
    }
    return 1;
  }
  return null;
}

export function methodStagesFor(
  member: ts.MethodDeclaration,
  inherited: number | null,
  directive: number | null,
): number | null {
  const explicit = parseFusedDecoratorMaxStages(member);
  const contract = replayDecorator(member);
  if (contract === "barrier" && (explicit !== null || directive !== null)) {
    const source = member.getSourceFile();
    const line = source.getLineAndCharacterOfPosition(member.getStart(source)).line + 1;
    throw new UnfusableBarrierError(
      source.fileName + ":" + String(line),
      "An @barrier method cannot also be fused.",
    );
  }
  // An explicit helper keeps its original body inside a class-wide @fused.
  return explicit ?? (contract ? null : inherited);
}
