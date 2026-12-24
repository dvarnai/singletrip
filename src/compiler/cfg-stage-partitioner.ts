import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import {
  expressionReferencesVars,
  tryLowerGuardExpression,
} from "./guard-ast-lowering.ts";
import { expressionOperation } from "./database-operation.ts";
import { isBarrierStatement, isTrustedReturn } from "./replay-annotations.ts";
import { validateReplayMutations } from "./replay-mutations.ts";
import type { AwaitOperationKind } from "./types/await-operation-kind.ts";
import type { StagePartition } from "./types/stage-partition.ts";

export function classifyStatementAwaitKind(
  stmt: ts.Statement,
  sourceFile: ts.SourceFile,
): AwaitOperationKind {
  if (isBarrierStatement(stmt, sourceFile)) {
    return "barrier";
  }
  // The replay check runs before partitioning. An explicitly trusted helper can
  // participate in capture, including a nested service on the same coordinator.
  let detected: AwaitOperationKind =
    ts.isReturnStatement(stmt) && stmt.expression
      ? (expressionOperation(stmt.expression) ??
        (isTrustedReturn(stmt, sourceFile) ? "read" : "none"))
      : "none";
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      return;
    }
    if (ts.isAwaitExpression(node) && detected !== "write") {
      detected = expressionOperation(node.expression) ?? "read";
    }
    ts.forEachChild(node, visit);
  };
  visit(stmt);
  return detected;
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

export function hasNestedExit(statement: ts.Statement): boolean {
  function visit(node: ts.Node): boolean {
    if (ts.isFunctionLike(node)) {
      return false;
    }
    return (
      ts.isReturnStatement(node) ||
      ts.isThrowStatement(node) ||
      !!ts.forEachChild(node, visit)
    );
  }
  return (
    !ts.isReturnStatement(statement) &&
    !ts.isThrowStatement(statement) &&
    visit(statement)
  );
}

function classifyMutationGuard(
  stmt: ts.Statement,
  sourceFile: ts.SourceFile,
  currentDbVars: ReadonlySet<string>,
  loc: string,
  maxStages: number,
  afterWrite: boolean,
): "ok" | "split-stage" {
  if (
    !ts.isIfStatement(stmt) ||
    stmt.elseStatement ||
    !statementUnconditionallyAborts(stmt.thenStatement)
  ) {
    if (hasNestedExit(stmt)) {
      throw new UnfusableBarrierError(
        loc,
        "Use a top-level if with a direct return or throw for a guard around a mutation.",
      );
    }
    return "ok";
  }
  // SQL guards gate every write in a stage. Checking RETURNING in that same
  // stage would make the write depend on itself. Check hydrated rows in JS.
  if (afterWrite) {
    return "split-stage";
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
): readonly StagePartition[] {
  const kinds = statements.map((stmt) => classifyStatementAwaitKind(stmt, sourceFile));

  const partitions: StagePartition[] = [];
  let currentStmts: ts.Statement[] = [];
  let currentHasWrites = false;
  let currentHasQueries = false;
  let currentDbVars = new Set<string>();
  let stageCounter = 0;

  const addImplicitSegment = (segment: readonly ts.Statement[]): void => {
    // Only explicit barrier statements opt out of mutation validation.
    validateReplayMutations(segment, sourceFile, fileName);
    partitions.push({ kind: "barrier-segment", statements: segment });
  };

  const flushCurrentStage = (): void => {
    if (currentStmts.length === 0) {
      return;
    }
    // A JS-only segment before or after a barrier consumes no database stage.
    if (!currentHasQueries) {
      addImplicitSegment(currentStmts);
      currentStmts = [];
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
    currentHasQueries = false;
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
      if (kinds.slice(idx + 1).includes("write") && maxStages <= 1) {
        throw new UnfusableBarrierError(
          loc,
          "Cannot fuse a database mutation across an external barrier. Use @fused({ maxStages: 2 }) or move external I/O outside the fused method.",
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
      const guardCheck = classifyMutationGuard(
        stmt,
        sourceFile,
        currentDbVars,
        loc,
        maxStages,
        currentHasWrites,
      );
      if (guardCheck === "split-stage") {
        flushCurrentStage();
        addImplicitSegment([stmt]);
        continue;
      }
    }

    currentHasWrites ||= kind === "write";
    currentHasQueries ||= kind !== "none";
    collectStatementBoundDbVars(stmt, sourceFile, currentDbVars);
    currentStmts.push(stmt);
  }

  flushCurrentStage();

  if (stageCounter > maxStages) {
    throw new UnfusableBarrierError(
      statements[0]
        ? `${fileName}:${String(lineOf(statements[0], sourceFile))}`
        : fileName,
      `Method requires ${String(stageCounter)} database stages, exceeding configured maxStages (${String(maxStages)}). Move guards before the first write where possible or explicitly allow separate stages.`,
    );
  }

  return partitions;
}
