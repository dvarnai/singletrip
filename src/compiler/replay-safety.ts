import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import {
  databaseOperation,
  isPromiseAll,
  isDirectOperation,
  isLiteralBatch,
  unwrapExpression,
} from "./database-operation.ts";
import {
  directExpression,
  directCall,
  isBarrierStatement,
  isReplayable,
  isWriteHelper,
} from "./replay-annotations.ts";
import { isReplayableClass, methodContract } from "./replay-classes.ts";
import { isQueryExpression } from "./query-expressions.ts";
import { returnedOpaqueAlias, returnsEitherOperand } from "./returned-aliases.ts";
import { standaloneQuery } from "./direct-query.ts";
import { wrapperRejection } from "./query-wrapper.ts";
import { readsGetter } from "./visible-getter.ts";
import { isGlobal } from "./local-bindings.ts";
import {
  isCollectionProjection,
  isCurrentDate,
  isMemoizedCall,
} from "./replay-bindings.ts";

const CONVERSIONS = new Set(["Number", "String", "Boolean", "BigInt"]);
const BUILTIN_CONSTRUCTORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "Date",
  "Uint8Array",
  "TextEncoder",
  "TextDecoder",
]);

function isBuiltinCall(node: ts.CallExpression, stmt: ts.Statement): boolean {
  const target = node.expression;
  if (databaseOperation(node) || isMemoizedCall(node) || isQueryExpression(node, stmt)) {
    return true;
  }
  if (ts.isIdentifier(target)) {
    return CONVERSIONS.has(target.text) && isGlobal(target);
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

// Returning an opaque helper implicitly awaits its result, even without an
// await token. Follow only expressions which can supply that return value.
// Predicates, argument computations and returns inside callbacks stay local.
function flowsToReturn(node: ts.CallExpression, stmt: ts.Statement): boolean {
  let value: ts.Expression = node;
  for (;;) {
    const parent: ts.Node = value.parent;
    if (ts.isReturnStatement(parent)) {
      return (
        parent === stmt ||
        ts.findAncestor(parent, (p) => p === stmt || ts.isFunctionLike(p)) === stmt
      );
    }
    if (
      ts.isArrayLiteralExpression(parent) &&
      ts.isCallExpression(parent.parent) &&
      isPromiseAll(parent.parent)
    ) {
      value = parent.parent;
      continue;
    }
    if (
      ts.isAwaitExpression(parent) ||
      (ts.isConditionalExpression(parent) && parent.condition !== value) ||
      (ts.isBinaryExpression(parent) && returnsOperand(parent, value)) ||
      (ts.isExpression(parent) && unwrapExpression(parent) === unwrapExpression(value))
    ) {
      value = parent;
      continue;
    }
    return false;
  }
}

function returnsOperand(expr: ts.BinaryExpression, value: ts.Expression): boolean {
  const op = expr.operatorToken.kind;
  return (
    returnsEitherOperand(op) || (op === ts.SyntaxKind.CommaToken && value === expr.right)
  );
}

function checkCallPosition(
  node: ts.CallExpression | ts.NewExpression,
  stmt: ts.Statement,
  source: ts.SourceFile,
): void {
  if (
    ts.isCallExpression(node) &&
    (databaseOperation(node) ||
      isWriteHelper(node) ||
      (isReplayable(node, stmt, source) && flowsToReturn(node, stmt))) &&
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
    // An implicit return in a concise arrow keeps the expression's original
    // parent. Stop at that arrow, while still rejecting nested callbacks.
    const boundary =
      ts.isReturnStatement(stmt) && stmt.expression ? stmt.expression.parent : stmt;
    let parent = node.parent;
    while (parent !== boundary) {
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
      ? isReplayableClass(node) ||
        (ts.isIdentifier(target) &&
          BUILTIN_CONSTRUCTORS.has(target.text) &&
          isGlobal(target))
      : isQueryExpression(node, stmt);
  if (!recognized && !isReplayable(node, stmt, source)) {
    const method = ts.isCallExpression(node) && methodContract(node).method;
    const detail = method && wrapperRejection(method);
    reject(
      node,
      source,
      'Call to "' +
        callName(target) +
        '" may run twice during capture and replay. ' +
        (detail ? detail + " " : "For queries use a typed session proxy. ") +
        "Use @replayable on the method or /* @singletrip-replayable */ here only if safe to repeat. " +
        "Move effects outside fusion, decorate a method with @barrier or use a separate /* @singletrip-barrier */ statement.",
    );
  }
}

function checkBarrierNode(
  node: ts.Node,
  stmt: ts.Statement,
  source: ts.SourceFile,
  checkArguments: boolean,
): void {
  if (
    ts.isCallExpression(node) &&
    (databaseOperation(node) ||
      isWriteHelper(node) ||
      (checkArguments && methodContract(node).contract === "replay"))
  ) {
    reject(
      node,
      source,
      "Keep database calls in a separate statement from @barrier or /* @singletrip-barrier */.",
    );
  }
  if (
    checkArguments &&
    (ts.isCallExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isTaggedTemplateExpression(node))
  ) {
    checkInvocation(node, stmt, source);
  }
}

function assertStatementSafe(stmt: ts.Statement, source: ts.SourceFile): void {
  const barrier = isBarrierStatement(stmt, source);
  const root = directCall(stmt);
  const declaredBarrier = root && methodContract(root).contract === "barrier";
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && standaloneQuery(node)) {
      reject(
        node,
        source,
        "Run a stored procedure as a standalone query outside fusion.",
      );
    }
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
      return;
    }
    if (!barrier && readsGetter(node)) {
      reject(
        node,
        source,
        "A getter may run twice during capture and replay. Read it outside fusion and pass the value as an argument.",
      );
    }
    if (
      ts.isCallExpression(node) &&
      node !== root &&
      methodContract(node).contract === "barrier"
    ) {
      reject(
        node,
        source,
        "Use @barrier calls in a separate top-level statement outside capture and replay.",
      );
    }
    if (barrier) {
      checkBarrierNode(node, stmt, source, !!declaredBarrier && node !== root);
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
  const alias = returnedOpaqueAlias(statements, source);
  if (alias) {
    reject(
      alias,
      source,
      "A returned alias may implicitly await a conditional query. Await the helper directly in a separate statement or return the recognized query directly.",
    );
  }
}
