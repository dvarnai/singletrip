import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import { fusedApplication, isFusedDecorator } from "./replay-decorators.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

export function rejectOptIn(node: ts.Node, reason: string): never {
  const file = node.getSourceFile();
  const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  throw new UnfusableBarrierError(file.fileName + ":" + String(line), reason);
}

function stageLimit(node: ts.Node, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    rejectOptIn(node, "Use a positive integer literal for maxStages.");
  }
  return value;
}

export function isFusionDirective(node: ts.Node): node is ts.ExpressionStatement {
  if (!ts.isExpressionStatement(node)) {
    return false;
  }
  const expr = unwrapExpression(node.expression);
  return ts.isStringLiteralLike(expr) && /^use\s+singletrip\b/iu.test(expr.text.trim());
}

export function directiveStages(block: ts.SourceFile | ts.Block): number | null {
  let stages: number | null = null;
  for (const statement of block.statements) {
    if (!isFusionDirective(statement)) {
      continue;
    }
    if (statement !== block.statements[0]) {
      rejectOptIn(
        statement,
        'Place "use singletrip" first in the module or async function body, before imports and other statements.',
      );
    }
    const expr = statement.expression;
    const match = ts.isStringLiteral(expr)
      ? /^use singletrip(?::\s*maxStages\s*=\s*(\d+))?$/u.exec(expr.text.trim())
      : null;
    if (!match) {
      rejectOptIn(
        statement,
        'Invalid fusion directive. Use "use singletrip" or "use singletrip: maxStages=2".',
      );
    }
    stages = stageLimit(statement, Number(match[1] ?? 1));
  }
  return stages;
}

function readOptions(arg: ts.ObjectLiteralExpression): number {
  const seen = new Set<string>();
  let stages = 1;
  for (const prop of arg.properties) {
    if (
      !ts.isPropertyAssignment(prop) ||
      !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
    ) {
      rejectOptIn(prop, "Specify @fused options as literal properties without spreads.");
    }
    const key = prop.name.text;
    if (seen.has(key)) {
      rejectOptIn(prop, "Duplicate @fused option " + key + ".");
    }
    seen.add(key);
    const value = prop.initializer;
    if (key === "maxStages") {
      stages = stageLimit(prop, ts.isNumericLiteral(value) ? Number(value.text) : NaN);
    } else if (
      key !== "untransformed" ||
      !ts.isStringLiteral(value) ||
      !["error", "staged"].includes(value.text)
    ) {
      rejectOptIn(
        prop,
        'Supported @fused options are maxStages and untransformed ("error" or "staged").',
      );
    }
  }
  return stages;
}

export function decoratorStages(
  node: ts.ClassLikeDeclaration | ts.MethodDeclaration,
): number | null {
  const decorators = ts.getDecorators(node)?.filter(isFusedDecorator);
  const dec = decorators?.[0];
  if (!dec) {
    return null;
  }
  if (decorators[1]) {
    rejectOptIn(decorators[1], "Use only one @fused decorator per declaration.");
  }
  const expr = fusedApplication(dec);
  if (!expr || !ts.isCallExpression(expr) || !expr.arguments.length) {
    return 1;
  }
  const arg = expr.arguments[0];
  if (expr.arguments.length !== 1 || !arg || !ts.isObjectLiteralExpression(arg)) {
    rejectOptIn(
      dec,
      "Use @fused or supply a literal options object such as @fused({ maxStages: 2 }).",
    );
  }
  return readOptions(arg);
}

// An imported alias or namespace re-export can hide the spelling of @fused.
export function mayContainFusion(code: string): boolean {
  return code.includes("@") || /use\s+singletrip|\\/iu.test(code);
}
