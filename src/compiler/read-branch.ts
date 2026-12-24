import ts from "typescript";
import { isPlainBranchRead } from "../core/sql-intent.ts";
import { classifyStatementAwaitKind } from "./cfg-stage-partitioner.ts";
import { unwrapExpression } from "./database-operation.ts";
import { databaseReceiver } from "./database-receiver.ts";
import { directQuery } from "./direct-query.ts";
import { tryLowerGuardExpression } from "./guard-ast-lowering.ts";
import { GuardBindings } from "./guard-bindings.ts";
import { isBarrierStatement } from "./replay-annotations.ts";
import { assertReplaySafe } from "./replay-safety.ts";
import { validateSymbolicInputs } from "./symbolic-inputs.ts";

function returned(stmt: ts.Statement | undefined) {
  if (stmt && ts.isBlock(stmt) && stmt.statements.length === 1) {
    stmt = stmt.statements[0];
  }
  return stmt && ts.isReturnStatement(stmt) ? stmt.expression : undefined;
}

function terminal(statements: readonly ts.Statement[]) {
  const last = statements.at(-1);
  const prev = statements.at(-2);
  if (!last) {
    return undefined;
  }
  if (ts.isIfStatement(last) && last.elseStatement) {
    return {
      condition: last.expression,
      yes: returned(last.thenStatement),
      no: returned(last.elseStatement),
      prefix: statements.slice(0, -1),
    };
  }
  if (prev && ts.isIfStatement(prev) && !prev.elseStatement) {
    const yes = returned(prev.thenStatement);
    if (yes && ts.isCallExpression(unwrapAwait(yes))) {
      return {
        condition: prev.expression,
        yes,
        no: returned(last),
        prefix: statements.slice(0, -2),
      };
    }
  }
  if (ts.isReturnStatement(last) && last.expression) {
    const expr = unwrapAwait(last.expression);
    if (ts.isConditionalExpression(expr)) {
      return {
        condition: expr.condition,
        yes: expr.whenTrue,
        no: expr.whenFalse,
        prefix: statements.slice(0, -1),
      };
    }
  }
  return undefined;
}

function unwrapAwait(raw: ts.Expression) {
  const expr = unwrapExpression(raw);
  return ts.isAwaitExpression(expr) ? unwrapExpression(expr.expression) : expr;
}

// Both query descriptors are built during capture. Their construction must
// have no user callbacks, effects, generated values or dynamic accessors.
function plainValue(raw: ts.Expression): boolean {
  const value = unwrapExpression(raw);
  if (ts.isPropertyAccessExpression(value)) {
    return plainValue(value.expression);
  }
  if (ts.isElementAccessExpression(value)) {
    return (
      ts.isNumericLiteral(value.argumentExpression) &&
      value.argumentExpression.text === "0" &&
      plainValue(value.expression)
    );
  }
  return (
    ts.isIdentifier(value) ||
    ts.isStringLiteralLike(value) ||
    ts.isNumericLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.ThisKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword
  );
}

function readArm(raw: ts.Expression, source: ts.SourceFile) {
  const call = unwrapAwait(raw);
  if (
    !ts.isCallExpression(call) ||
    ts.isOptionalChain(call) ||
    !ts.isPropertyAccessExpression(call.expression) ||
    call.expression.name.text !== "query" ||
    !plainValue(call.expression.expression) ||
    databaseReceiver(call.expression.expression) !== "client" ||
    directQuery(call) !== "read"
  ) {
    return undefined;
  }
  const [text, params] = call.arguments;
  if (
    !text ||
    !ts.isStringLiteralLike(text) ||
    !isPlainBranchRead(text.text) ||
    (params &&
      (!ts.isArrayLiteralExpression(params) || !params.elements.every(plainValue)))
  ) {
    return undefined;
  }
  const stmt = ts.setTextRange(ts.factory.createReturnStatement(call), raw);
  if (isBarrierStatement(stmt, source)) {
    return undefined;
  }
  return { stmt, call };
}

function plainCondition(node: ts.Node): boolean {
  if (ts.isBinaryExpression(node)) {
    return plainCondition(node.left) && plainCondition(node.right);
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return (
      node.operator === ts.SyntaxKind.ExclamationToken && plainCondition(node.operand)
    );
  }
  if (ts.isParenthesizedExpression(node)) {
    return plainCondition(node.expression);
  }
  return ts.isExpression(node) && plainValue(node);
}

/** Terminal, mutually exclusive SELECTs. The prefix is validated exactly as
 * in a linear stage and both arms must pass the same replay and data checks. */
export function readBranch(statements: readonly ts.Statement[], source: ts.SourceFile) {
  const parts = terminal(statements);
  if (
    !parts?.yes ||
    !parts.no ||
    !parts.prefix.length ||
    !plainCondition(parts.condition)
  ) {
    return undefined;
  }
  const { condition, prefix } = parts;
  const positive = readArm(parts.yes, source);
  const negative = readArm(parts.no, source);
  if (!positive || !negative) {
    return undefined;
  }
  const bindings = new GuardBindings();
  let reads = false;
  for (const stmt of prefix) {
    const kind = classifyStatementAwaitKind(stmt, source);
    if (kind === "barrier" || kind === "write") {
      return undefined;
    }
    reads ||= kind === "read";
    bindings.observe(stmt);
  }
  if (!reads || !bindings.reference(condition)) {
    return undefined;
  }
  const sql = tryLowerGuardExpression(condition, source, bindings, false, "__stGuard");
  if (!sql) {
    return undefined;
  }
  const decision = ts.setTextRange(
    ts.factory.createExpressionStatement(condition),
    condition,
  );
  assertReplaySafe([decision, negative.stmt], source);
  validateSymbolicInputs([...prefix, negative.stmt], source, false);
  validateSymbolicInputs([...prefix, positive.stmt], source, false);
  const yes = positive.call.getText(source);
  const no = negative.call.getText(source);
  return {
    statements: [...prefix, positive.stmt],
    code: `return await __st.branch(() => ${sql}, () => (${condition.getText(source)}), () => (${yes}), () => (${no}));`,
  };
}
