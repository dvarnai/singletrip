import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import { isUnbound, singleDeclaration } from "./local-bindings.ts";
import { resolveReference, resolveTypeReference } from "./relative-declarations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import type { ReplayContract } from "./types/replay-contract.ts";

function decoratorOrigin(target: ts.Expression): string | undefined {
  const origin = resolveReference(target);
  return typeof origin === "string" ? origin : undefined;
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
      return name === "replayable" || name === "barrier" || isFusedDecorator(node);
    }
    return !!ts.forEachChild(node, visit);
  }
  return visit(source);
}

function unresolvedMarker(dec: ts.Decorator, target: ts.Expression) {
  if (ts.isIdentifier(target) && target.text === "fused" && isUnbound(target)) {
    return true;
  }
  let base = target;
  while (ts.isPropertyAccessExpression(base)) {
    base = base.expression;
  }
  if (!ts.isIdentifier(base)) {
    return false;
  }
  const binding = singleDeclaration(base);
  if (
    !binding ||
    (!ts.isImportSpecifier(binding) &&
      !ts.isNamespaceImport(binding) &&
      !ts.isImportClause(binding))
  ) {
    return false;
  }
  // Follow the type side only for diagnostics, never to authorize execution.
  const erased = resolveTypeReference(target);
  const name = ts.isPropertyAccessExpression(target) ? target.name.text : base.text;
  const imported =
    ts.isImportSpecifier(binding) && binding.propertyName?.text === "fused";
  if (erased === "singletrip:fused" || (!erased && (name === "fused" || imported))) {
    invalid(
      dec,
      'Import fused as a runtime value from "singletrip" or a resolvable source re-export.',
    );
  }
  return false;
}

// An immutable alias may name the decorator itself or a configured factory
// result. Preserve the actual call so its options still undergo validation.
export function fusedApplication(
  dec: ts.Decorator,
): ts.Decorator | ts.CallExpression | undefined {
  let expr = unwrapExpression(dec.expression);
  const seen = new Set<ts.Node>();
  let application: ts.Decorator | ts.CallExpression = dec;
  while (!seen.has(expr)) {
    seen.add(expr);
    if (ts.isCallExpression(expr)) {
      if (ts.isCallExpression(application)) {
        return undefined;
      }
      application = expr;
      expr = unwrapExpression(expr.expression);
      continue;
    }
    const resolved = resolveReference(expr);
    if (resolved === "singletrip:fused" || (!resolved && unresolvedMarker(dec, expr))) {
      return application;
    }
    if (
      !resolved ||
      typeof resolved === "string" ||
      !ts.isVariableDeclaration(resolved) ||
      !ts.isVariableDeclarationList(resolved.parent) ||
      !(resolved.parent.flags & ts.NodeFlags.Const) ||
      !resolved.initializer
    ) {
      return undefined;
    }
    expr = unwrapExpression(resolved.initializer);
  }
  return undefined;
}

export function isFusedDecorator(dec: ts.Decorator): boolean {
  return !!fusedApplication(dec);
}
