import ts from "typescript";
import { directQuery } from "./direct-query.ts";
import { rejectOptIn } from "./fusion-opt-in.ts";
import { isBatchRead } from "./input-batch-read.ts";
import { localConstant, provenBatchValues } from "./input-batch-values.ts";
import { declaration, isGlobal } from "./local-bindings.ts";
import { isBarrierStatement } from "./replay-annotations.ts";
import { validateReplayMutations } from "./replay-mutations.ts";
import { assertReplaySafe } from "./replay-safety.ts";
import type { FusionTarget } from "./types/fusion-target.ts";
import type { SourceMappedChunk } from "./types/source-mapped-chunk.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

function receiver(value: ts.Expression, method: string) {
  const expr = unwrapExpression(value);
  if (
    !ts.isCallExpression(expr) ||
    ts.isOptionalChain(expr) ||
    !ts.isPropertyAccessExpression(expr.expression) ||
    ts.isOptionalChain(expr.expression) ||
    expr.expression.name.text !== method ||
    expr.arguments.length !== 1
  ) {
    return undefined;
  }
  const arg = expr.arguments[0];
  return arg && { owner: expr.expression.expression, arg: unwrapExpression(arg) };
}

function readResult(
  result: ts.Expression,
  item: ts.Declaration,
  previous: ts.Statement | undefined,
  implicitAwait: boolean,
) {
  const value = unwrapExpression(result);
  const rows =
    ts.isElementAccessExpression(value) &&
    ts.isNumericLiteral(value.argumentExpression) &&
    value.argumentExpression.text === "0"
      ? unwrapExpression(value.expression)
      : value;
  const projected = ts.isPropertyAccessExpression(rows) && rows.name.text === "rows";
  let base = projected ? unwrapExpression(rows.expression) : value;
  if (previous) {
    const local = localConstant(previous);
    if (!local || !ts.isIdentifier(base) || declaration(base) !== local.entry) {
      return undefined;
    }
    base = local.value;
  }
  const call = ts.isAwaitExpression(base)
    ? unwrapExpression(base.expression)
    : implicitAwait && !projected && !previous
      ? base
      : undefined;
  if (!call || !ts.isCallExpression(call) || !isBatchRead(call, item)) {
    return undefined;
  }
  // Only a known raw result exposes the plain rows array. A repository
  // projection may return an entirely different value.
  return !projected || directQuery(call) ? call : undefined;
}

function callbackRead(callback: ts.ArrowFunction) {
  const item = callback.parameters[0];
  if (
    !item ||
    callback.parameters.length !== 1 ||
    !ts.isIdentifier(item.name) ||
    item.dotDotDotToken ||
    item.initializer
  ) {
    return undefined;
  }
  const body = callback.body;
  if (!ts.isBlock(body)) {
    return readResult(body, item, undefined, true);
  }
  const stmt = body.statements.at(-1);
  if (
    !stmt ||
    !ts.isReturnStatement(stmt) ||
    !stmt.expression ||
    body.statements.length > 2
  ) {
    return undefined;
  }
  return readResult(stmt.expression, item, body.statements.at(-2), true);
}

function mapPlan(statement: ts.Statement, output: ts.Declaration | undefined) {
  const local = localConstant(statement);
  if (output !== local?.entry) {
    return undefined;
  }
  const root =
    ts.isReturnStatement(statement) || ts.isExpressionStatement(statement)
      ? statement.expression
      : local?.value;
  if (!root) {
    return undefined;
  }
  const value = unwrapExpression(root);
  const promised = ts.isAwaitExpression(value)
    ? value.expression
    : ts.isReturnStatement(statement)
      ? value
      : undefined;
  const all = promised && receiver(promised, "all");
  if (
    !all ||
    !ts.isIdentifier(all.owner) ||
    all.owner.text !== "Promise" ||
    !isGlobal(all.owner)
  ) {
    return undefined;
  }
  const map = receiver(all.arg, "map");
  if (!map || !ts.isArrowFunction(map.arg)) {
    return undefined;
  }
  const read = callbackRead(map.arg);
  return read && { input: map.owner, read };
}

function pushedResult(
  action: ts.Expression,
  statement: ts.Statement | undefined,
  output: ts.Declaration,
) {
  const local = statement && localConstant(statement);
  const push = receiver(action, "push");
  if (
    local?.entry !== output ||
    !ts.isArrayLiteralExpression(local.value) ||
    local.value.elements.length ||
    !push ||
    !ts.isIdentifier(push.owner) ||
    declaration(push.owner) !== output
  ) {
    return undefined;
  }
  return push.arg;
}

function loopPlan(
  statement: ts.ForOfStatement,
  output: ts.Declaration | undefined,
  prefix: ts.Statement[],
) {
  const vars = statement.initializer;
  if (
    statement.awaitModifier ||
    !ts.isVariableDeclarationList(vars) ||
    !(vars.flags & ts.NodeFlags.Const) ||
    vars.declarations.length !== 1
  ) {
    return undefined;
  }
  const item = vars.declarations[0];
  if (!item || !ts.isIdentifier(item.name) || item.initializer) {
    return undefined;
  }
  const body = statement.statement;
  const parts = ts.isBlock(body) ? body.statements : [body];
  const inner = parts.at(-1);
  if (!inner || !ts.isExpressionStatement(inner) || parts.length > (output ? 2 : 1)) {
    return undefined;
  }
  const action = output
    ? pushedResult(inner.expression, prefix.pop(), output)
    : unwrapExpression(inner.expression);
  const read = action && readResult(action, item, parts.at(-2), false);
  return read && { input: statement.expression, read };
}

function matchInputBatch(target: FusionTarget) {
  const prefix = [...target.statements];
  let statement = prefix.pop();
  let output: ts.Declaration | undefined;
  if (statement && ts.isReturnStatement(statement) && statement.expression) {
    const value = unwrapExpression(statement.expression);
    if (ts.isIdentifier(value)) {
      output = declaration(value);
      if (!output) {
        return undefined;
      }
      statement = prefix.pop();
    }
  }
  if (!statement) {
    return undefined;
  }
  const plan = ts.isForOfStatement(statement)
    ? loopPlan(statement, output, prefix)
    : mapPlan(statement, output);
  if (!plan || !provenBatchValues(target, prefix, plan.input)) {
    return undefined;
  }
  return plan;
}

function verifyBatch(
  target: FusionTarget,
  read: ts.CallExpression,
  source: ts.SourceFile,
) {
  const check = (node: ts.Node): void => {
    if (ts.isStatement(node) && isBarrierStatement(node, source)) {
      rejectOptIn(node, "Move barriers outside the input batch.");
    }
    ts.forEachChild(node, check);
  };
  check(target.fnNode);
  const returned = ts.setTextRange(ts.factory.createReturnStatement(read), read);
  assertReplaySafe([returned], source);
  validateReplayMutations(target.statements, source, source.fileName);
}

/** Match a complete independent read loop. Leave all other control flow
 * to the ordinary compiler, including its strict replay diagnostics. */
export function compileInputBatch(
  target: FusionTarget,
  options: {
    readonly thisExpr: string;
    readonly paramsArrayExpr: string;
    readonly sourceLocation: string;
    readonly sourceFile: ts.SourceFile;
    readonly fullCode: string;
    readonly isTsFile: boolean;
  },
): SourceMappedChunk | undefined {
  const batch = matchInputBatch(target);
  const first = target.statements[0];
  const last = target.statements.at(-1);
  if (!batch || !first || !last) {
    return undefined;
  }
  const { sourceFile, fullCode, sourceLocation } = options;
  verifyBatch(target, batch.read, sourceFile);
  const args = options.thisExpr + ", " + options.paramsArrayExpr;
  const meta =
    'marker: "__singletrip_compiled__", sourceLocation: ' +
    JSON.stringify(sourceLocation);
  const header = [
    "{",
    `  __stAssertStandalone(${args}, { ${meta} });`,
    `  return __stExecFuse(${args}, {`,
    `    ${meta}, targetName: ${JSON.stringify(target.targetName)}, hasWrites: false,`,
    "    execute: async (_this, _args, __st) => {",
  ];
  // Change only the iterable. Both passes keep the original map/loop shape,
  // but replay observes the same bounded input even if its owner changed it.
  const start = first.getStart(sourceFile);
  const input = batch.input;
  const body = (
    fullCode.slice(start, input.getStart(sourceFile)) +
    '__st.memo("batch", () => __st.batchInputs(' +
    input.getText(sourceFile) +
    "))" +
    fullCode.slice(input.getEnd(), last.getEnd())
  ).split("\n");
  const footer = ["    },", "  });", "}"];
  const line = (offset: number) => sourceFile.getLineAndCharacterOfPosition(offset).line;
  const firstLine = line(start);
  return {
    code: [...header, ...body, ...footer].join("\n"),
    lineMappings: [
      ...header.map(() => line(target.body.getStart(sourceFile))),
      ...body.map((_, i) => firstLine + i),
      ...footer.map(() => line(target.body.getEnd())),
    ],
  };
}
