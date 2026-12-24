import ts from "typescript";
import {
  classifyStatementAwaitKind,
  collectStatementBoundDbVars,
  statementUnconditionallyAborts,
} from "./cfg-stage-partitioner.ts";
import { tryLowerGuardExpression } from "./guard-ast-lowering.ts";
import type { StagePartition } from "./types/stage-partition.ts";
import type { TextEditPatch } from "./types/text-edit-patch.ts";

const DETERMINISTIC_CALL_NAMES = new Set([
  "generateUuidV7",
  "randomUUID",
  "crypto.randomUUID",
  "Date.now",
]);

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
    if (ts.isCallExpression(node)) {
      const calleeText = node.expression.getText(sourceFile);
      if (DETERMINISTIC_CALL_NAMES.has(calleeText)) {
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
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Date" &&
      (!node.arguments || node.arguments.length === 0)
    ) {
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

function collectDeclaredNames(statements: readonly ts.Statement[]): readonly string[] {
  const names: string[] = [];
  const collectBinding = (binding: ts.BindingName): void => {
    if (ts.isIdentifier(binding)) {
      names.push(binding.text);
      return;
    }
    for (const elem of binding.elements) {
      if (ts.isBindingElement(elem)) {
        collectBinding(elem.name);
      }
    }
  };
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBinding(decl.name);
      }
    }
  }
  return names;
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
  const dbVars = new Set<string>();
  let lastIdx = -1;
  for (const [idx, stmt] of statements.entries()) {
    const awaitKind = classifyStatementAwaitKind(stmt, sourceFile);
    if (awaitKind !== "none") {
      lastIdx = idx;
      collectStatementBoundDbVars(stmt, sourceFile, dbVars);
      continue;
    }
    if (
      ts.isIfStatement(stmt) &&
      !stmt.elseStatement &&
      statementUnconditionallyAborts(stmt.thenStatement) &&
      tryLowerGuardExpression(stmt.expression, sourceFile, dbVars, true, "__stGuard") !==
        null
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

export function lowerStageStatements(options: {
  readonly statements: readonly ts.Statement[];
  readonly hasWrites: boolean;
  readonly sourceFile: ts.SourceFile;
  readonly fullCode: string;
  readonly isTsFile: boolean;
  readonly wrapEarlyReturnForMultiStage: boolean;
  readonly initialDbVars?: ReadonlySet<string>;
}): string {
  const activeDbVars = new Set<string>(options.initialDbVars ?? []);
  const memoCounterRef = { count: 0 };
  const dummyReturn = options.isTsFile ? "undefined as never" : "undefined";
  const earlyTrueLiteral = options.isTsFile ? "true as const" : "true";
  const lastCaptureIdx = computeLastCaptureIndex(options.statements, options.sourceFile);
  const shouldInsertCaptureCutoff = shouldEmitPostCaptureCutoff(
    options.statements,
    lastCaptureIdx,
    options.wrapEarlyReturnForMultiStage,
  );
  const emitted: string[] = [];

  for (const [stmtIdx, stmt] of options.statements.entries()) {
    if (
      ts.isIfStatement(stmt) &&
      !stmt.elseStatement &&
      statementUnconditionallyAborts(stmt.thenStatement)
    ) {
      const line =
        options.sourceFile.getLineAndCharacterOfPosition(
          stmt.getStart(options.sourceFile),
        ).line + 1;
      const lowered = tryLowerGuardExpression(
        stmt.expression,
        options.sourceFile,
        activeDbVars,
        true,
        "__stGuard",
      );
      const condText = stmt.expression.getText(options.sourceFile);
      const thenText = formatAbortBranchForStage(
        stmt.thenStatement,
        options.sourceFile,
        options.fullCode,
        memoCounterRef,
        options.wrapEarlyReturnForMultiStage,
        earlyTrueLiteral,
      );

      emitted.push(
        lowered !== null
          ? `if (__st.isCapturing) { __st.registerGuard("L${String(line)}", () => ${lowered}); } else if (${condText}) ${thenText}`
          : `if (!__st.isCapturing && (${condText})) ${thenText}`,
      );
      if (shouldInsertCaptureCutoff && stmtIdx === lastCaptureIdx) {
        emitted.push(`if (__st.isCapturing) { return ${dummyReturn}; }`);
      }
      continue;
    }

    if (ts.isReturnStatement(stmt)) {
      emitted.push(
        emitLoweredReturnStatement({
          stmt,
          sourceFile: options.sourceFile,
          fullCode: options.fullCode,
          memoCounterRef,
          wrapEarlyReturnForMultiStage: options.wrapEarlyReturnForMultiStage,
          dummyReturn,
          earlyTrueLiteral,
        }),
      );
      continue;
    }

    collectStatementBoundDbVars(stmt, options.sourceFile, activeDbVars);
    emitted.push(
      rewriteMemoizedCallsInRange(
        stmt,
        options.sourceFile,
        options.fullCode,
        memoCounterRef,
      ),
    );
    if (shouldInsertCaptureCutoff && stmtIdx === lastCaptureIdx) {
      emitted.push(`if (__st.isCapturing) { return ${dummyReturn}; }`);
    }
  }

  return emitted.join("\n");
}

export function emitMultiStageBody(options: {
  readonly partitions: readonly StagePartition[];
  readonly targetName: string;
  readonly sourceLocation: string;
  readonly thisExpr: string;
  readonly paramsArrayExpr: string;
  readonly sourceFile: ts.SourceFile;
  readonly fullCode: string;
  readonly isTsFile: boolean;
}): string {
  const chunks: string[] = [];
  const dummyReturn = options.isTsFile ? "undefined as never" : "undefined";
  const earlyFalseLiteral = options.isTsFile ? "false as const" : "false";
  const cumulativeDbVars = new Set<string>();

  for (const [partIdx, part] of options.partitions.entries()) {
    if (part.kind === "barrier-segment") {
      for (const stmt of part.statements) {
        chunks.push(
          options.fullCode.slice(stmt.getStart(options.sourceFile), stmt.getEnd()),
        );
      }
      continue;
    }

    const isLastPartition = partIdx === options.partitions.length - 1;
    const exportedVars = isLastPartition ? [] : collectDeclaredNames(part.statements);
    const bodyText = lowerStageStatements({
      statements: part.statements,
      hasWrites: part.hasWrites,
      sourceFile: options.sourceFile,
      fullCode: options.fullCode,
      isTsFile: options.isTsFile,
      wrapEarlyReturnForMultiStage: !isLastPartition,
      initialDbVars: cumulativeDbVars,
    });
    for (const dbVar of part.dbVariables) {
      cumulativeDbVars.add(dbVar);
    }

    const exportFields = exportedVars.length > 0 ? `, ${exportedVars.join(", ")}` : "";
    const allowanceLine =
      part.stageIndex > 0
        ? `  stageAllowance: { additionalTrips: 1, reason: ${JSON.stringify(`fused:stage-${String(part.stageIndex + 1)}`)} },\n`
        : "";
    const invokedExpr = isLastPartition
      ? `__stExecFuse(${options.thisExpr}, ${options.paramsArrayExpr}, {\n` +
        `  marker: "__singletrip_compiled__",\n` +
        `  targetName: ${JSON.stringify(`${options.targetName}#stage${String(part.stageIndex + 1)}`)},\n` +
        `  sourceLocation: ${JSON.stringify(options.sourceLocation)},\n` +
        allowanceLine +
        `  hasWrites: ${String(part.hasWrites)},\n` +
        `  execute: async (_this, _args, __st) => {\n${bodyText}\n  },\n})`
      : `__stExecFuse(${options.thisExpr}, ${options.paramsArrayExpr}, {\n` +
        `  marker: "__singletrip_compiled__",\n` +
        `  targetName: ${JSON.stringify(`${options.targetName}#stage${String(part.stageIndex + 1)}`)},\n` +
        `  sourceLocation: ${JSON.stringify(options.sourceLocation)},\n` +
        allowanceLine +
        `  hasWrites: ${String(part.hasWrites)},\n` +
        `  execute: async (_this, _args, __st) => {\n${bodyText}\n` +
        `    if (__st.isCapturing) { return ${dummyReturn}; }\n` +
        `    return { __stEarly: ${earlyFalseLiteral}${exportFields} };\n  },\n})`;

    if (isLastPartition) {
      chunks.push(`return await ${invokedExpr};`);
    } else {
      const stageVar = `__stStage${String(part.stageIndex)}`;
      chunks.push(`const ${stageVar} = await ${invokedExpr};`);
      chunks.push(`if (${stageVar}.__stEarly) { return ${stageVar}.__stVal; }`);
      if (exportedVars.length > 0) {
        chunks.push(`const { ${exportedVars.join(", ")} } = ${stageVar};`);
      }
    }
  }

  return `{\n${chunks.join("\n")}\n}`;
}
