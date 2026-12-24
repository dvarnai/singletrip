import ts from "typescript";
import {
  classifyStatementAwaitKind,
  statementUnconditionallyAborts,
  hasNestedExit,
} from "./cfg-stage-partitioner.ts";
import { databaseReceiver } from "./database-receiver.ts";
import { scalarSubstitution } from "./scalar-bindings.ts";
import { GuardBindings } from "./guard-bindings.ts";
import { tryLowerGuardExpression } from "./guard-ast-lowering.ts";
import { isCurrentDate, isMemoizedCall } from "./replay-bindings.ts";
import type { SourceMappedChunk } from "./types/source-mapped-chunk.ts";
import type { TextEditPatch } from "./types/text-edit-patch.ts";

export function applyTextPatches(
  source: string,
  patches: readonly TextEditPatch[],
): string {
  const sorted = [...patches].sort((a, b) => b.start - a.start);
  let output = source;
  for (const patch of sorted) {
    output = output.slice(0, patch.start) + patch.replacement + output.slice(patch.end);
  }
  return output;
}

function rewriteMemoizedCallsInRange(
  baseNode: ts.Node,
  sourceFile: ts.SourceFile,
  fullCode: string,
  memoCounterRef: { count: number },
): string {
  const patches: TextEditPatch[] = [];
  const baseStart = baseNode.getStart(sourceFile);
  const baseEnd = baseNode.getEnd();

  const visit = (node: ts.Node): void => {
    if (
      node !== baseNode &&
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node))
    ) {
      return;
    }
    const scalar = scalarSubstitution(node);
    if (scalar) {
      patches.push({
        start: node.getStart(sourceFile) - baseStart,
        end: node.getEnd() - baseStart,
        replacement:
          "(__st.isCapturing ? " + scalar + " : (" + node.getText(sourceFile) + "))",
      });
      return;
    }
    // Structural client interfaces can also describe an ordinary driver. Check
    // the actual facade before even constructing its query during capture.
    if (ts.isPropertyAccessExpression(node)) {
      const kind = databaseReceiver(node.expression);
      if (kind === "pool" || kind === "relationalClient") {
        patches.push({
          start: node.expression.getStart(sourceFile) - baseStart,
          end: node.expression.getEnd() - baseStart,
          replacement: "__st.requireBound(" + node.expression.getText(sourceFile) + ")",
        });
        return;
      }
    }
    if (ts.isCallExpression(node)) {
      if (isMemoizedCall(node)) {
        const slot = `m${String(memoCounterRef.count)}`;
        memoCounterRef.count += 1;
        const callText = fullCode.slice(node.getStart(sourceFile), node.getEnd());
        patches.push({
          start: node.getStart(sourceFile) - baseStart,
          end: node.getEnd() - baseStart,
          replacement: `__st.memo("${slot}", () => ${callText})`,
        });
        return;
      }
    }
    if (ts.isNewExpression(node) && isCurrentDate(node)) {
      const slot = `m${String(memoCounterRef.count)}`;
      memoCounterRef.count += 1;
      const newText = fullCode.slice(node.getStart(sourceFile), node.getEnd());
      patches.push({
        start: node.getStart(sourceFile) - baseStart,
        end: node.getEnd() - baseStart,
        replacement: `__st.memo("${slot}", () => ${newText})`,
      });
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(baseNode);
  return applyTextPatches(fullCode.slice(baseStart, baseEnd), patches);
}

function formatAbortBranchForStage(
  branch: ts.Statement,
  sourceFile: ts.SourceFile,
  fullCode: string,
  memoCounterRef: { count: number },
  wrapEarlyReturn: boolean,
  earlyTrueLiteral: string,
): string {
  const raw = rewriteMemoizedCallsInRange(branch, sourceFile, fullCode, memoCounterRef);
  if (!wrapEarlyReturn) {
    return raw;
  }
  if (ts.isReturnStatement(branch)) {
    const exprText = branch.expression
      ? rewriteMemoizedCallsInRange(
          branch.expression,
          sourceFile,
          fullCode,
          memoCounterRef,
        )
      : "undefined";
    return `{ return { __stEarly: ${earlyTrueLiteral}, __stVal: ${exprText} }; }`;
  }
  if (ts.isBlock(branch)) {
    const last = branch.statements.at(-1);
    if (last && ts.isReturnStatement(last)) {
      const prefixStmts = branch.statements
        .slice(0, -1)
        .map((s) => rewriteMemoizedCallsInRange(s, sourceFile, fullCode, memoCounterRef))
        .join("\n");
      const exprText = last.expression
        ? rewriteMemoizedCallsInRange(
            last.expression,
            sourceFile,
            fullCode,
            memoCounterRef,
          )
        : "undefined";
      return `{\n${prefixStmts}\nreturn { __stEarly: ${earlyTrueLiteral}, __stVal: ${exprText} };\n}`;
    }
  }
  return raw;
}

function computeLastCaptureIndex(
  statements: readonly ts.Statement[],
  sourceFile: ts.SourceFile,
): number {
  const bindings = new GuardBindings();
  let lastIdx = -1;
  for (const [idx, stmt] of statements.entries()) {
    bindings.observe(stmt);
    const awaitKind = classifyStatementAwaitKind(stmt, sourceFile);
    if (awaitKind !== "none") {
      lastIdx = idx;
      continue;
    }
    if (
      ts.isIfStatement(stmt) &&
      !stmt.elseStatement &&
      statementUnconditionallyAborts(stmt.thenStatement) &&
      tryLowerGuardExpression(
        stmt.expression,
        sourceFile,
        bindings,
        true,
        "__stGuard",
      ) !== null
    ) {
      lastIdx = idx;
    }
  }
  return lastIdx;
}

function emitLoweredReturnStatement(options: {
  readonly stmt: ts.ReturnStatement;
  readonly sourceFile: ts.SourceFile;
  readonly fullCode: string;
  readonly memoCounterRef: { count: number };
  readonly wrapEarlyReturnForMultiStage: boolean;
  readonly dummyReturn: string;
  readonly earlyTrueLiteral: string;
}): string {
  const rawExprText = options.stmt.expression
    ? rewriteMemoizedCallsInRange(
        options.stmt.expression,
        options.sourceFile,
        options.fullCode,
        options.memoCounterRef,
      )
    : "undefined";
  const returnAwaitKind = classifyStatementAwaitKind(options.stmt, options.sourceFile);
  if (returnAwaitKind !== "none") {
    const needsImplicitAwait =
      options.stmt.expression !== undefined &&
      !ts.isAwaitExpression(options.stmt.expression);
    const awaitedExpr = needsImplicitAwait ? `await (${rawExprText})` : rawExprText;
    return options.wrapEarlyReturnForMultiStage
      ? `{ const __stRet = ${awaitedExpr}; if (__st.isCapturing) { return ${options.dummyReturn}; } return { __stEarly: ${options.earlyTrueLiteral}, __stVal: __stRet }; }`
      : `return ${awaitedExpr};`;
  }
  return options.wrapEarlyReturnForMultiStage
    ? `if (__st.isCapturing) { return ${options.dummyReturn}; } return { __stEarly: ${options.earlyTrueLiteral}, __stVal: ${rawExprText} };`
    : `if (__st.isCapturing) { try { return ${rawExprText}; } catch { return ${options.dummyReturn}; } } return ${rawExprText};`;
}

function shouldEmitPostCaptureCutoff(
  statements: readonly ts.Statement[],
  lastCaptureIdx: number,
  wrapEarlyReturnForMultiStage: boolean,
): boolean {
  if (lastCaptureIdx < 0) {
    return false;
  }
  const tailAfterCapture = statements.slice(lastCaptureIdx + 1);
  if (tailAfterCapture.length === 0) {
    return false;
  }
  const singleTailReturn =
    !wrapEarlyReturnForMultiStage &&
    tailAfterCapture.length === 1 &&
    tailAfterCapture[0] !== undefined &&
    ts.isReturnStatement(tailAfterCapture[0]);
  return !singleTailReturn;
}

export function pushMappedStmtLines(
  codeLines: string[],
  lineMappings: (number | null)[],
  text: string,
  startOrigLine: number,
  endOrigLine: number,
): void {
  const split = text.split("\n");
  for (const [offset, piece] of split.entries()) {
    codeLines.push(piece);
    lineMappings.push(Math.min(endOrigLine, startOrigLine + offset));
  }
}

export function lowerStageStatements(options: {
  readonly terminalRead?: string | undefined;
  readonly statements: readonly ts.Statement[];
  readonly sourceFile: ts.SourceFile;
  readonly fullCode: string;
  readonly isTsFile: boolean;
  readonly wrapEarlyReturnForMultiStage: boolean;
}): SourceMappedChunk & { readonly hasReplayOnlyGuard: boolean } {
  let hasReplayOnlyGuard = false;
  const bindings = new GuardBindings();
  const memoCounterRef = { count: 0 };
  const dummyReturn = options.isTsFile ? "undefined as never" : "undefined";
  const earlyTrueLiteral = options.isTsFile ? "true as const" : "true";
  const lastCaptureIdx = computeLastCaptureIndex(options.statements, options.sourceFile);
  const shouldInsertCaptureCutoff = shouldEmitPostCaptureCutoff(
    options.statements,
    lastCaptureIdx,
    options.wrapEarlyReturnForMultiStage,
  );
  const codeLines: string[] = [];
  const lineMappings: (number | null)[] = [];

  for (const [stmtIdx, stmt] of options.statements.entries()) {
    const startOrigLine = options.sourceFile.getLineAndCharacterOfPosition(
      stmt.getStart(options.sourceFile),
    ).line;
    const endOrigLine = options.sourceFile.getLineAndCharacterOfPosition(
      stmt.getEnd(),
    ).line;

    if (
      ts.isIfStatement(stmt) &&
      !stmt.elseStatement &&
      statementUnconditionallyAborts(stmt.thenStatement)
    ) {
      const lowered = tryLowerGuardExpression(
        stmt.expression,
        options.sourceFile,
        bindings,
        true,
        "__stGuard",
      );
      hasReplayOnlyGuard ||= lowered === null;
      const condText = stmt.expression.getText(options.sourceFile);
      const thenText = formatAbortBranchForStage(
        stmt.thenStatement,
        options.sourceFile,
        options.fullCode,
        memoCounterRef,
        options.wrapEarlyReturnForMultiStage,
        earlyTrueLiteral,
      );
      const guardCode =
        lowered !== null
          ? `if (__st.isCapturing) { __st.registerGuard("L${String(startOrigLine + 1)}", () => ${lowered}); } else if (${condText})`
          : `if (!__st.isCapturing && (${condText}))`;
      const branchLine = options.sourceFile.getLineAndCharacterOfPosition(
        stmt.thenStatement.getStart(options.sourceFile),
      ).line;
      pushMappedStmtLines(codeLines, lineMappings, guardCode, startOrigLine, branchLine);
      pushMappedStmtLines(codeLines, lineMappings, thenText, branchLine, endOrigLine);
      if (shouldInsertCaptureCutoff && stmtIdx === lastCaptureIdx) {
        codeLines.push(`if (__st.isCapturing) { return ${dummyReturn}; }`);
        lineMappings.push(endOrigLine);
      }
      continue;
    }

    if (ts.isReturnStatement(stmt)) {
      const retCode =
        (stmtIdx === options.statements.length - 1 ? options.terminalRead : undefined) ??
        emitLoweredReturnStatement({
          stmt,
          sourceFile: options.sourceFile,
          fullCode: options.fullCode,
          memoCounterRef,
          wrapEarlyReturnForMultiStage: options.wrapEarlyReturnForMultiStage,
          dummyReturn,
          earlyTrueLiteral,
        });
      pushMappedStmtLines(codeLines, lineMappings, retCode, startOrigLine, endOrigLine);
      continue;
    }

    hasReplayOnlyGuard ||= hasNestedExit(stmt);
    bindings.observe(stmt);
    const rewritten = rewriteMemoizedCallsInRange(
      stmt,
      options.sourceFile,
      options.fullCode,
      memoCounterRef,
    );
    pushMappedStmtLines(codeLines, lineMappings, rewritten, startOrigLine, endOrigLine);
    if (shouldInsertCaptureCutoff && stmtIdx === lastCaptureIdx) {
      codeLines.push(`if (__st.isCapturing) { return ${dummyReturn}; }`);
      lineMappings.push(endOrigLine);
    }
  }

  return { code: codeLines.join("\n"), lineMappings, hasReplayOnlyGuard };
}
