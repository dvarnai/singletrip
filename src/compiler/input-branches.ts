import ts from "typescript";
import { databaseOperation, unwrapExpression } from "./database-operation.ts";
import { rejectOptIn } from "./fusion-opt-in.ts";
import { InputDecision, inputLiteral } from "./input-decision.ts";
import { methodContract } from "./replay-classes.ts";
import { hasMarker } from "./replay-marker.ts";
import type { FusionTarget } from "./types/fusion-target.ts";
import type { InputBranch } from "./types/input-branch.ts";
import type { SourceMappedChunk } from "./types/source-mapped-chunk.ts";

function arm(
  condition: ts.Expression | undefined,
  statement: ts.Statement | undefined,
): InputBranch | undefined {
  if (statement && ts.isBlock(statement) && statement.statements.length === 1) {
    statement = statement.statements[0];
  }
  if (!statement || !ts.isReturnStatement(statement)) {
    return undefined;
  }
  const result = statement.expression && unwrapExpression(statement.expression);
  if (!result || inputLiteral(result)) {
    return { condition, statement, query: false };
  }
  const call = ts.isAwaitExpression(result)
    ? unwrapExpression(result.expression)
    : result;
  // An opaque helper cannot establish a query shape, even if the caller
  // promises its side effects are safe to replay.
  if (
    !ts.isCallExpression(call) ||
    !databaseOperation(call) ||
    methodContract(call).contract === "write"
  ) {
    return undefined;
  }
  return { condition, statement, query: true };
}

function asReturn(expr: ts.Expression) {
  return ts.setTextRange(ts.factory.createReturnStatement(expr), expr);
}

function conditionalArms(
  first: ts.Statement,
  fallback: ts.Statement | undefined,
  decision: InputDecision,
): InputBranch[] | undefined {
  let condition: ts.Expression;
  let yes: ts.Statement;
  let no: ts.Statement | undefined;
  if (ts.isIfStatement(first) && !(first.elseStatement && fallback)) {
    condition = first.expression;
    yes = first.thenStatement;
    no = first.elseStatement ?? fallback;
  } else if (ts.isReturnStatement(first) && first.expression && !fallback) {
    const root = unwrapExpression(first.expression);
    const value = ts.isAwaitExpression(root) ? unwrapExpression(root.expression) : root;
    if (!ts.isConditionalExpression(value)) {
      return undefined;
    }
    condition = value.condition;
    yes = asReturn(value.whenTrue);
    no = asReturn(value.whenFalse);
  } else {
    return undefined;
  }
  if (!decision.accepts(condition)) {
    return undefined;
  }
  const positive = arm(condition, yes);
  const negative = arm(undefined, no);
  return positive && negative ? [positive, negative] : undefined;
}

function switchArms(
  first: ts.SwitchStatement,
  fallback: ts.Statement | undefined,
  decision: InputDecision,
): InputBranch[] | undefined {
  if (!decision.accepts(first.expression)) {
    return undefined;
  }
  const branches: InputBranch[] = [];
  let hasDefault = false;
  for (const clause of first.caseBlock.clauses) {
    const key = ts.isCaseClause(clause) ? clause.expression : undefined;
    if (
      (key && !decision.accepts(key)) ||
      (!key && hasDefault) ||
      clause.statements.length !== 1
    ) {
      return undefined;
    }
    const branch = arm(key, clause.statements[0]);
    if (!branch) {
      return undefined;
    }
    branches.push(branch);
    hasDefault ||= !key;
  }
  if (fallback && !hasDefault) {
    const otherwise = arm(undefined, fallback);
    if (otherwise) {
      branches.push(otherwise);
      return branches;
    }
  }
  return hasDefault && !fallback ? branches : undefined;
}

// Selection must happen before capture. A nested call could receive symbolic
// inputs and choose a different arm during replay, so require a standalone call.
export function inputBranches(
  target: FusionTarget,
  options: {
    readonly thisExpr: string;
    readonly paramsArrayExpr: string;
    readonly sourceLocation: string;
    readonly sourceFile: ts.SourceFile;
  },
) {
  const decision = new InputDecision(target.fnNode);
  const prelude: ts.VariableStatement[] = [];
  for (const stmt of target.statements) {
    if (!ts.isVariableStatement(stmt)) {
      break;
    }
    if (!decision.addConstants(stmt)) {
      return undefined;
    }
    prelude.push(stmt);
  }
  const [first, fallback, extra] = target.statements.slice(prelude.length);
  if (!first || extra) {
    return undefined;
  }
  const branches = ts.isSwitchStatement(first)
    ? switchArms(first, fallback, decision)
    : conditionalArms(first, fallback, decision);
  if (!branches?.some((branch) => branch.query)) {
    return undefined;
  }
  const source = options.sourceFile;
  const checkBarrier = (node: ts.Node): void => {
    if (hasMarker(node, source, "@singletrip-barrier")) {
      rejectOptIn(node, "Move an external barrier outside the terminal query branches.");
    }
    ts.forEachChild(node, checkBarrier);
  };
  if (target.body.getText(source).includes("@singletrip-barrier")) {
    checkBarrier(target.body);
  }
  const line = (node: ts.Node) =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line;
  const emit = (
    renderArm: (stmt: ts.ReturnStatement) => SourceMappedChunk,
  ): SourceMappedChunk => {
    const parts: string[] = [];
    const mappings: (number | null)[] = [];
    const add = (code: string, start: number) => {
      parts.push(code);
      mappings.push(...code.split("\n").map((_, offset) => start + offset));
    };
    add("{", line(target.body));
    add(
      `__stAssertStandalone(${options.thisExpr}, ${options.paramsArrayExpr}, { marker: "__singletrip_compiled__", sourceLocation: ${JSON.stringify(options.sourceLocation)} });`,
      line(prelude[0] ?? first),
    );
    for (const stmt of prelude) {
      add(stmt.getText(source), line(stmt));
    }
    const selector = ts.isSwitchStatement(first) && first.expression;
    if (selector) {
      add(`switch (${selector.getText(source)}) {`, line(selector));
    }
    for (const { condition, statement, query } of branches) {
      const key = condition?.getText(source);
      const header = selector
        ? key
          ? "case " + key + ":"
          : "default:"
        : key
          ? "if (" + key + ")"
          : "else";
      add(header, line(condition ?? statement));
      if (query) {
        const body = renderArm(statement);
        parts.push(body.code);
        mappings.push(...body.lineMappings);
      } else {
        const result = statement.expression?.getText(source);
        add(result ? `{ return ${result}; }` : "{ return; }", line(statement));
      }
    }
    const end = source.getLineAndCharacterOfPosition(target.body.getEnd()).line;
    if (selector) {
      add("}", end);
    }
    add("}", end);
    return { code: parts.join("\n"), lineMappings: mappings };
  };
  return { emit };
}
