import ts from "typescript";
import { MAX_INPUT_BATCH_SIZE } from "../core/input-batch.ts";
import { rejectOptIn } from "./fusion-opt-in.ts";
import { declaration, isUnbound } from "./local-bindings.ts";
import { resolveTypeOrigin } from "./relative-declarations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import type { FusionTarget } from "./types/fusion-target.ts";

export function scalarLiteral(input: ts.Expression): boolean {
  const value = unwrapExpression(input);
  return (
    ts.isStringLiteralLike(value) ||
    ts.isNumericLiteral(value) ||
    ts.isBigIntLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isPrefixUnaryExpression(value) &&
      value.operator === ts.SyntaxKind.MinusToken &&
      (ts.isNumericLiteral(value.operand) || ts.isBigIntLiteral(value.operand)))
  );
}

function typedInput(
  type: ts.TypeNode,
  array: boolean,
  seen = new Set<ts.Node>(),
): boolean {
  if (seen.has(type)) {
    return false;
  }
  seen.add(type);
  if (
    ts.isParenthesizedTypeNode(type) ||
    (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword)
  ) {
    return typedInput(type.type, array, seen);
  }
  if (ts.isUnionTypeNode(type)) {
    return type.types.every((part) => typedInput(part, array, new Set(seen)));
  }
  if (ts.isTypeReferenceNode(type)) {
    const name = type.typeName;
    const element = type.typeArguments?.[0];
    if (
      array &&
      ts.isIdentifier(name) &&
      isUnbound(name) &&
      element &&
      (name.text === "Array" || name.text === "ReadonlyArray")
    ) {
      return typedInput(element, false, seen);
    }
    const origin = resolveTypeOrigin(type);
    return (
      !!origin &&
      typeof origin !== "string" &&
      ts.isTypeAliasDeclaration(origin) &&
      typedInput(origin.type, array, seen)
    );
  }
  if (array) {
    return ts.isArrayTypeNode(type) && typedInput(type.elementType, false, seen);
  }
  return scalarType(type);
}

function scalarType(type: ts.TypeNode) {
  return (
    type.kind === ts.SyntaxKind.StringKeyword ||
    type.kind === ts.SyntaxKind.NumberKeyword ||
    type.kind === ts.SyntaxKind.BigIntKeyword ||
    type.kind === ts.SyntaxKind.BooleanKeyword ||
    (ts.isLiteralTypeNode(type) && scalarLiteral(type.literal))
  );
}

export function localConstant(stmt: ts.Statement) {
  if (
    !ts.isVariableStatement(stmt) ||
    !(stmt.declarationList.flags & ts.NodeFlags.Const) ||
    stmt.declarationList.declarations.length !== 1
  ) {
    return undefined;
  }
  const entry = stmt.declarationList.declarations[0];
  if (!entry || !ts.isIdentifier(entry.name) || !entry.initializer) {
    return undefined;
  }
  return { entry, value: unwrapExpression(entry.initializer) };
}

// Only allow declarations actually consumed by the input expression. In
// particular, no preceding query may supply symbolic values to the loop.
export function provenBatchValues(
  target: FusionTarget,
  declarations: readonly ts.Statement[],
  input: ts.Expression,
): boolean {
  let value = unwrapExpression(input);
  for (const stmt of [...declarations].reverse()) {
    const local = localConstant(stmt);
    if (!local || !ts.isIdentifier(value) || declaration(value) !== local.entry) {
      return false;
    }
    value = local.value;
  }
  if (ts.isArrayLiteralExpression(value)) {
    if (value.elements.length > MAX_INPUT_BATCH_SIZE) {
      rejectOptIn(
        value,
        `A fused input batch permits at most ${String(MAX_INPUT_BATCH_SIZE)} values.`,
      );
    }
    return value.elements.every(scalarLiteral);
  }
  if (!ts.isIdentifier(value)) {
    return false;
  }
  const source = declaration(value);
  return (
    !!source &&
    ts.isParameter(source) &&
    source.parent === target.fnNode &&
    !!source.type &&
    typedInput(source.type, true)
  );
}
