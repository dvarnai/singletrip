import ts from "typescript";
import { unwrapExpression } from "./database-operation.ts";

// Scan trivia as tokens so text inside strings, line comments or another
// comment cannot accidentally grant permission to replay.
function hasMarker(node: ts.Node, source: ts.SourceFile, marker: string): boolean {
  const trivia = source.text.slice(node.getFullStart(), node.getStart(source));
  if (!trivia.includes(marker)) {
    return false;
  }
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    trivia,
  );
  let matched = false;
  for (
    let token = scanner.scan();
    token !== ts.SyntaxKind.EndOfFileToken;
    token = scanner.scan()
  ) {
    if (
      token === ts.SyntaxKind.WhitespaceTrivia ||
      token === ts.SyntaxKind.NewLineTrivia
    ) {
      continue;
    }
    matched =
      token === ts.SyntaxKind.MultiLineCommentTrivia &&
      scanner.getTokenText().slice(2, -2).trim() === marker;
  }
  return matched;
}

export function directExpression(stmt: ts.Statement): ts.Expression | undefined {
  if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
    return stmt.declarationList.declarations[0]?.initializer;
  }
  if (ts.isExpressionStatement(stmt) || ts.isReturnStatement(stmt)) {
    return stmt.expression;
  }
  return undefined;
}

export function isBarrierStatement(stmt: ts.Statement, source: ts.SourceFile): boolean {
  const raw = directExpression(stmt);
  if (!raw) {
    return false;
  }
  const expr = unwrapExpression(raw);
  return (
    hasMarker(stmt, source, "@singletrip-barrier") ||
    hasMarker(raw, source, "@singletrip-barrier") ||
    hasMarker(expr, source, "@singletrip-barrier") ||
    (ts.isAwaitExpression(expr) &&
      hasMarker(expr.expression, source, "@singletrip-barrier"))
  );
}

export function isReplayable(
  node: ts.Expression,
  stmt: ts.Statement,
  source: ts.SourceFile,
): boolean {
  const marked = (target: ts.Node) => hasMarker(target, source, "@singletrip-replayable");
  // Only the outer call in a chain can own trivia at the start of the chain.
  // Its arguments and receiver calls must pass their own independent checks.
  if (
    (ts.isPropertyAccessExpression(node.parent) ||
      ts.isElementAccessExpression(node.parent) ||
      ts.isCallExpression(node.parent) ||
      ts.isTaggedTemplateExpression(node.parent)) &&
    node.parent.getStart(source) === node.getStart(source)
  ) {
    return false;
  }
  let current = node;
  while (current.parent !== stmt) {
    if (marked(current)) {
      return true;
    }
    const parent = current.parent;
    if (
      ts.isAwaitExpression(parent) ||
      (ts.isExpression(parent) && unwrapExpression(parent) === node)
    ) {
      current = parent;
      continue;
    }
    break;
  }
  return marked(current) || (directExpression(stmt) === current && marked(stmt));
}

export function isTrustedReturn(
  stmt: ts.ReturnStatement,
  source: ts.SourceFile,
): boolean {
  if (!stmt.expression) {
    return false;
  }
  const value = unwrapExpression(stmt.expression);
  return ts.isCallExpression(value) && isReplayable(value, stmt, source);
}
