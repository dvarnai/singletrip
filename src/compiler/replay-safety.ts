import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import {
  databaseOperation,
  isKyselyUpdate,
  isPromiseAll,
  isDirectOperation,
  isLiteralBatch,
  unwrapExpression,
} from "./database-operation.ts";
import {
  directExpression,
  isBarrierStatement,
  isReplayable,
} from "./replay-annotations.ts";
import { declaration, importedFrom, isGlobal } from "./local-bindings.ts";
import {
  isCollectionProjection,
  isCurrentDate,
  isMemoizedCall,
} from "./replay-bindings.ts";

const CONVERSIONS = new Set(["Number", "String", "Boolean", "BigInt"]);
const SQL_EXPRESSIONS = new Set([
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "and",
  "or",
  "not",
  "isNull",
  "isNotNull",
  "inArray",
  "notInArray",
  "asc",
  "desc",
  "count",
  "sum",
  "min",
  "max",
  "avg",
]);
const BUILTIN_CONSTRUCTORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "Date",
  "Uint8Array",
  "TextEncoder",
  "TextDecoder",
]);

function insideDatabaseCall(node: ts.Node, stmt: ts.Statement): boolean {
  let parent = node.parent;
  while (parent !== stmt) {
    if (ts.isCallExpression(parent) && databaseOperation(parent)) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

function isExpressionBuilder(node: ts.CallExpression): boolean {
  const target = node.expression;
  if (!ts.isIdentifier(target)) {
    return false;
  }
  const fn = ts.findAncestor(node, ts.isFunctionLike);
  if (!fn || !ts.isArrowFunction(fn)) {
    return false;
  }
  const arg = fn.parameters[0];
  if (!arg || !ts.isIdentifier(arg.name) || declaration(target) !== arg) {
    return false;
  }
  const parent = fn.parent;
  return (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    parent.expression.name.text === "set" &&
    databaseOperation(parent) === "write" &&
    isKyselyUpdate(parent)
  );
}

function isBuiltinCall(node: ts.CallExpression, stmt: ts.Statement): boolean {
  const target = node.expression;
  if (databaseOperation(node) || isMemoizedCall(node)) {
    return true;
  }
  if (ts.isIdentifier(target)) {
    return (
      (CONVERSIONS.has(target.text) && isGlobal(target)) ||
      isExpressionBuilder(node) ||
      (SQL_EXPRESSIONS.has(target.text) &&
        insideDatabaseCall(node, stmt) &&
        importedFrom(target, "drizzle-orm"))
    );
  }
  if (!ts.isPropertyAccessExpression(target)) {
    return false;
  }
  const method = target.name.text;
  const owner = target.expression;
  if (ts.isIdentifier(owner) && isPromiseAll(node)) {
    return isGlobal(owner) && isLiteralBatch(node);
  }
  if (ts.isIdentifier(owner) && owner.text === "Math" && isGlobal(owner)) {
    return /^(?:round|floor|ceil|abs|min|max|trunc)$/u.test(method);
  }
  if (method === "includes" && ts.isArrayLiteralExpression(owner)) {
    return true;
  }
  return isCollectionProjection(node);
}

function callName(target: ts.Expression): string {
  if (ts.isIdentifier(target)) {
    return target.text;
  }
  if (ts.isPropertyAccessExpression(target)) {
    return target.name.text;
  }
  return "dynamic call";
}

function reject(node: ts.Node, source: ts.SourceFile, reason: string): never {
  const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  throw new UnfusableBarrierError(source.fileName + ":" + String(line), reason);
}

function isCapturedQuery(node: ts.CallExpression, stmt: ts.Statement): boolean {
  const expr = directExpression(stmt);
  if (!expr) {
    return false;
  }
  const root = unwrapExpression(expr);
  if (ts.isAwaitExpression(root)) {
    return isDirectOperation(node, root.expression);
  }
  if (ts.isReturnStatement(stmt) && isDirectOperation(node, root)) {
    return true;
  }
  // Also support projections of an unconditional awaited raw query.
  let base = root;
  while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) {
    base = unwrapExpression(base.expression);
  }
  return ts.isAwaitExpression(base) && isDirectOperation(node, base.expression);
}

function checkCallPosition(
  node: ts.CallExpression | ts.NewExpression,
  stmt: ts.Statement,
  source: ts.SourceFile,
): void {
  if (
    ts.isCallExpression(node) &&
    databaseOperation(node) &&
    !isCapturedQuery(node, stmt)
  ) {
    reject(
      node,
      source,
      "Database operations must be awaited or returned directly. Hoist nested or conditional queries into separate statements.",
    );
  }
  if (ts.isCallExpression(node) && isPromiseAll(node) && !isLiteralBatch(node)) {
    reject(
      node,
      source,
      "Use a literal Promise.all list of calls of one operation kind. Keep reads and writes in separate statements.",
    );
  }
  const memoized = ts.isCallExpression(node) ? isMemoizedCall(node) : isCurrentDate(node);
  if (memoized) {
    let parent = node.parent;
    while (parent !== stmt) {
      if (ts.isFunctionLike(parent)) {
        reject(
          node,
          source,
          "Hoist generated IDs and timestamps out of callbacks so replay can reuse them.",
        );
      }
      parent = parent.parent;
    }
    if (ts.isIfStatement(stmt)) {
      reject(
        node,
        source,
        "Hoist generated IDs and timestamps before the guard so replay can reuse them.",
      );
    }
  }
}

function checkInvocation(
  node: ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression,
  stmt: ts.Statement,
  source: ts.SourceFile,
): void {
  if (!ts.isTaggedTemplateExpression(node)) {
    checkCallPosition(node, stmt, source);
  }
  const target = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
  const recognized = ts.isCallExpression(node)
    ? isBuiltinCall(node, stmt)
    : ts.isNewExpression(node)
      ? ts.isIdentifier(target) &&
        BUILTIN_CONSTRUCTORS.has(target.text) &&
        isGlobal(target)
      : ts.isIdentifier(target) &&
        ((target.text === "pgSql" && importedFrom(target, "singletrip/pg")) ||
          (target.text === "sql" && importedFrom(target, "drizzle-orm", "kysely"))) &&
        insideDatabaseCall(node, stmt);
  if (!recognized && !isReplayable(node, stmt, source)) {
    reject(
      node,
      source,
      'Call to "' +
        callName(target) +
        '" may run twice during capture and replay. For queries use a typed session proxy. Mark this call /* @singletrip-replayable */ only if safe to repeat. ' +
        "Move effects outside fusion or put them in a separate /* @singletrip-barrier */ statement.",
    );
  }
}

function assertStatementSafe(stmt: ts.Statement, source: ts.SourceFile): void {
  const barrier = isBarrierStatement(stmt, source);
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
      return;
    }
    if (barrier) {
      if (ts.isCallExpression(node) && databaseOperation(node)) {
        reject(
          node,
          source,
          "Keep database calls in a separate statement from /* @singletrip-barrier */.",
        );
      }
    } else if (
      ts.isAwaitExpression(node) &&
      !ts.isCallExpression(unwrapExpression(node.expression))
    ) {
      if (
        !isReplayable(node, stmt, source) &&
        !isReplayable(node.expression, stmt, source)
      ) {
        reject(
          node,
          source,
          "Unknown awaited value may run twice. Use /* @singletrip-replayable */ only for a safe thenable, or await it outside fusion.",
        );
      }
    } else if (
      ts.isCallExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isTaggedTemplateExpression(node)
    ) {
      checkInvocation(node, stmt, source);
    }
    ts.forEachChild(node, visit);
  };
  visit(stmt);
}

export function assertReplaySafe(
  statements: readonly ts.Statement[],
  source: ts.SourceFile,
): void {
  for (const stmt of statements) {
    assertStatementSafe(stmt, source);
  }
}
