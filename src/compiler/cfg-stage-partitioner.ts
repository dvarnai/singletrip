import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import {
  expressionReferencesVars,
  tryLowerGuardExpression,
} from "./guard-ast-lowering.ts";
import type { AwaitOperationKind } from "./types/await-operation-kind.ts";
import type { CompilerDiagnostic } from "./types/compiler-diagnostic.ts";
import type { StagePartition } from "./types/stage-partition.ts";

const WRITE_METHOD_PATTERN =
  /\.(?:insert|update|delete|insertInto|updateTable|deleteFrom|mutate)\s*\(/u;

const READ_METHOD_PATTERN =
  /\.(?:select|selectFrom|findFirst|findMany|findById|findByIds|readWithGuards|coalesce)\s*\(/u;

const NON_SQL_BARRIER_PATTERN =
  /\b(?:fetch|setTimeout|argon2|bcrypt|scrypt|stripe)\b|crypto\.subtle\./u;

function hasBarrierComment(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  const trivia = sourceFile.text.slice(node.getFullStart(), node.getStart(sourceFile));
  return /\/\*\s*@singletrip-barrier\s*\*\//u.test(trivia);
}

function classifyExplicitAsyncTargetText(fullText: string): AwaitOperationKind | null {
  if (NON_SQL_BARRIER_PATTERN.test(fullText)) {
    return "barrier";
  }
  if (WRITE_METHOD_PATTERN.test(fullText)) {
    return "write";
  }
  const queryVerbMatch =
    /\.query(?:<[^>]*>)?\s*\(\s*(?:`|"|')(\s*(?:insert|update|delete)\b)/iu.exec(
      fullText,
    );
  if (queryVerbMatch) {
    return "write";
  }
  const pgSqlWriteMatch = /pgSql`\s*(?:insert|update|delete)\b/iu.exec(fullText);
  if (pgSqlWriteMatch) {
    return "write";
  }
  if (
    READ_METHOD_PATTERN.test(fullText) ||
    /\.query(?:<[^>]*>)?\s*\(/u.test(fullText) ||
    /\bPromise\.all\s*\(/u.test(fullText)
  ) {
    return "read";
  }
  return null;
}

function classifySingleAwaitExpr(
  awaitExpr: ts.AwaitExpression,
  sourceFile: ts.SourceFile,
): AwaitOperationKind | null {
  if (
    hasBarrierComment(awaitExpr, sourceFile) ||
    hasBarrierComment(awaitExpr.expression, sourceFile)
  ) {
    return "barrier";
  }
  return classifyExplicitAsyncTargetText(awaitExpr.getText(sourceFile));
}

function scanExplicitAwaitsInNode(
  stmt: ts.Statement,
  sourceFile: ts.SourceFile,
  unclassified?: ts.AwaitExpression[],
): AwaitOperationKind {
  let detected: AwaitOperationKind = "none";

  const visit = (node: ts.Node): void => {
    if (
      node !== stmt &&
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node))
    ) {
      return;
    }
    if (ts.isAwaitExpression(node)) {
      const classified = classifySingleAwaitExpr(node, sourceFile);
      if (classified === null) {
        unclassified?.push(node);
      }
      const kind = classified ?? "read";
      if (kind === "barrier") {
        detected = "barrier";
        return;
      }
      if (kind === "write") {
        detected = "write";
      } else if (detected === "none") {
        detected = "read";
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(stmt);
  return detected;
}

export function classifyStatementAwaitKind(
  stmt: ts.Statement,
  sourceFile: ts.SourceFile,
  unclassified?: ts.AwaitExpression[],
): AwaitOperationKind {
  const explicitKind = scanExplicitAwaitsInNode(stmt, sourceFile, unclassified);
  if (explicitKind !== "none") {
    return hasBarrierComment(stmt, sourceFile) ? "barrier" : explicitKind;
  }
  if (ts.isReturnStatement(stmt) && stmt.expression) {
    if (
      hasBarrierComment(stmt, sourceFile) ||
      hasBarrierComment(stmt.expression, sourceFile)
    ) {
      return "barrier";
    }
    const implicitReturnKind = classifyExplicitAsyncTargetText(
      stmt.expression.getText(sourceFile),
    );
    if (implicitReturnKind !== null) {
      return implicitReturnKind;
    }
  }
  return "none";
}

function collectBindingIdentifiers(name: ts.BindingName, target: Set<string>): void {
  if (ts.isIdentifier(name)) {
    target.add(name.text);
    return;
  }
  for (const elem of name.elements) {
    if (ts.isBindingElement(elem)) {
      collectBindingIdentifiers(elem.name, target);
    }
  }
}

export function collectStatementBoundDbVars(
  stmt: ts.Statement,
  sourceFile: ts.SourceFile,
  target: Set<string>,
): void {
  if (!ts.isVariableStatement(stmt)) {
    return;
  }
  const kind = classifyStatementAwaitKind(stmt, sourceFile);
  if (kind !== "read" && kind !== "write") {
    return;
  }
  for (const decl of stmt.declarationList.declarations) {
    if (decl.initializer) {
      collectBindingIdentifiers(decl.name, target);
    }
  }
}

export function statementUnconditionallyAborts(stmt: ts.Statement): boolean {
  if (ts.isThrowStatement(stmt) || ts.isReturnStatement(stmt)) {
    return true;
  }
  if (ts.isBlock(stmt) && stmt.statements.length > 0) {
    const last = stmt.statements.at(-1);
    return last ? statementUnconditionallyAborts(last) : false;
  }
  return false;
}

function isNonLinearControlFlowStatement(stmt: ts.Statement): boolean {
  return (
    ts.isIfStatement(stmt) ||
    ts.isForStatement(stmt) ||
    ts.isForOfStatement(stmt) ||
    ts.isForInStatement(stmt) ||
    ts.isWhileStatement(stmt) ||
    ts.isDoStatement(stmt) ||
    ts.isSwitchStatement(stmt) ||
    ts.isTryStatement(stmt)
  );
}

function lineOf(node: ts.Node, sourceFile: ts.SourceFile): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function classifyForPartition(
  statement: ts.Statement,
  sourceFile: ts.SourceFile,
  file: string,
  diagnostics: CompilerDiagnostic[],
): AwaitOperationKind {
  const unclassified: ts.AwaitExpression[] = [];
  const kind = classifyStatementAwaitKind(statement, sourceFile, unclassified);
  if (kind === "barrier") {
    return kind;
  }
  for (const node of unclassified) {
    const target = ts.isCallExpression(node.expression)
      ? node.expression.expression
      : node.expression;
    const name = ts.isIdentifier(target)
      ? target.text
      : ts.isPropertyAccessExpression(target)
        ? target.name.text
        : undefined;
    diagnostics.push({
      file,
      line: lineOf(node, sourceFile),
      message: `Unclassified await${name ? ` of "${name}"` : ""} is assumed replayable and may run twice during capture and replay. Move side effects outside the fused function or mark the statement with /* @singletrip-barrier */ and set maxStages if needed.`,
    });
  }
  return kind;
}

function hasWriteBeforeNextBarrier(
  kinds: readonly AwaitOperationKind[],
  fromIndex: number,
): boolean {
  for (let idx = fromIndex + 1; idx < kinds.length; idx += 1) {
    if (kinds[idx] === "barrier") {
      return false;
    }
    if (kinds[idx] === "write") {
      return true;
    }
  }
  return false;
}

function validateGuardBeforeWrite(
  stmt: ts.Statement,
  sourceFile: ts.SourceFile,
  currentDbVars: ReadonlySet<string>,
  loc: string,
  maxStages: number,
): "ok" | "split-stage" {
  if (
    !ts.isIfStatement(stmt) ||
    stmt.elseStatement ||
    !statementUnconditionallyAborts(stmt.thenStatement)
  ) {
    return "ok";
  }
  const lowered = tryLowerGuardExpression(
    stmt.expression,
    sourceFile,
    currentDbVars,
    true,
    "__stGuard",
  );
  if (lowered !== null) {
    return "ok";
  }
  const refVar = expressionReferencesVars(stmt.expression, currentDbVars) ?? "result";
  if (maxStages <= 1) {
    throw new UnfusableBarrierError(
      loc,
      `Guard condition "${stmt.expression.getText(sourceFile)}" invokes a non-SQL JavaScript operation on database row "${refVar}" before a mutation. Use SQL-compatible comparisons or opt into @fused({ maxStages: 2 }).`,
    );
  }
  return "split-stage";
}

export function partitionFusedStatements(
  statements: readonly ts.Statement[],
  sourceFile: ts.SourceFile,
  fileName: string,
  maxStages: number,
  diagnostics: CompilerDiagnostic[],
): readonly StagePartition[] {
  const kinds = statements.map((stmt) =>
    classifyForPartition(stmt, sourceFile, fileName, diagnostics),
  );
  const hasAnyLaterWrite = (fromIdx: number): boolean =>
    kinds.slice(fromIdx + 1).includes("write");

  const partitions: StagePartition[] = [];
  let currentStmts: ts.Statement[] = [];
  let currentHasWrites = false;
  let currentDbVars = new Set<string>();
  let stageCounter = 0;

  const flushCurrentStage = (): void => {
    if (currentStmts.length === 0) {
      return;
    }
    partitions.push({
      kind: "fused-stage",
      statements: currentStmts,
      hasWrites: currentHasWrites,
      stageIndex: stageCounter,
      dbVariables: currentDbVars,
    });
    stageCounter += 1;
    currentStmts = [];
    currentHasWrites = false;
    currentDbVars = new Set<string>();
  };

  for (let idx = 0; idx < statements.length; idx += 1) {
    const stmt = statements[idx];
    if (!stmt) {
      continue;
    }
    const kind = kinds[idx] ?? "none";
    const loc = `${fileName}:${String(lineOf(stmt, sourceFile))}`;

    if ((kind === "read" || kind === "write") && isNonLinearControlFlowStatement(stmt)) {
      throw new UnfusableBarrierError(
        loc,
        "Cannot fuse dynamic control-flow block (if/else, loop, switch, or try/catch) containing a database 'await' into a static CTE stage. Hoist queries into unconditional steps/bulk predicates or remove @fused from dynamic multi-trip workflows.",
      );
    }

    if (kind === "barrier") {
      if (hasAnyLaterWrite(idx) && maxStages <= 1) {
        throw new UnfusableBarrierError(
          loc,
          `Cannot fuse database mutation across non-SQL async barrier "${stmt.getText(sourceFile).trim()}". Opt into @fused({ maxStages: 2 }) or move external I/O outside the fused method.`,
        );
      }
      flushCurrentStage();
      partitions.push({ kind: "barrier-segment", statements: [stmt] });
      continue;
    }

    if (kind === "read" && currentHasWrites) {
      if (maxStages <= 1) {
        throw new UnfusableBarrierError(
          loc,
          "Database read after mutation in a 1-RTT fused method would read PostgreSQL's pre-statement MVCC snapshot. Use .returning() on the mutation or opt into @fused({ maxStages: 2 }).",
        );
      }
      flushCurrentStage();
    }

    if (currentHasWrites || hasWriteBeforeNextBarrier(kinds, idx)) {
      const guardCheck = validateGuardBeforeWrite(
        stmt,
        sourceFile,
        currentDbVars,
        loc,
        maxStages,
      );
      if (guardCheck === "split-stage") {
        flushCurrentStage();
        partitions.push({ kind: "barrier-segment", statements: [stmt] });
        continue;
      }
    }

    if (kind === "write") {
      currentHasWrites = true;
    }
    collectStatementBoundDbVars(stmt, sourceFile, currentDbVars);
    currentStmts.push(stmt);
  }

  flushCurrentStage();

  const fusedStageCount = partitions.filter((part) => part.kind === "fused-stage").length;
  if (fusedStageCount > maxStages) {
    const firstStmt = statements[0];
    const loc = firstStmt
      ? `${fileName}:${String(lineOf(firstStmt, sourceFile))}`
      : fileName;
    throw new UnfusableBarrierError(
      loc,
      `Method requires ${String(fusedStageCount)} database stages, exceeding configured maxStages (${String(maxStages)}).`,
    );
  }

  return partitions;
}
