import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import {
  databaseOperation,
  isPromiseAll,
  isDirectOperation,
  unwrapExpression,
} from "./database-operation.ts";
import { GuardBindings } from "./guard-bindings.ts";
import { declaration } from "./local-bindings.ts";
import { columnMapper } from "./query-wrapper-values.ts";
import { isReplayable, isTrustedReturn, isWriteHelper } from "./replay-annotations.ts";
import { prepareScalarParameters, scalarSubstitution } from "./scalar-bindings.ts";
import { assignmentTarget } from "./replay-mutations.ts";

function computed(node: ts.Node, root?: ts.Expression): boolean {
  if (ts.isElementAccessExpression(node)) {
    const key = unwrapExpression(node.argumentExpression);
    return ts.isStringLiteralLike(key)
      ? /^(?:[1-9]\d*|length|rowCount)$/u.test(key.text)
      : !ts.isNumericLiteral(key) || key.text !== "0";
  }
  if (!ts.isCallExpression(node)) {
    return (
      ts.isNewExpression(node) ||
      (ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent)) ||
      ts.isConditionalExpression(node) ||
      ts.isBinaryExpression(node) ||
      ts.isPrefixUnaryExpression(node) ||
      ts.isTypeOfExpression(node) ||
      ts.isSpreadElement(node) ||
      ts.isSpreadAssignment(node)
    );
  }
  if (databaseOperation(node)) {
    return false;
  }
  const stmt = ts.findAncestor(node, ts.isStatement);
  if (
    stmt &&
    isReplayable(node, stmt, node.getSourceFile()) &&
    !(root && isDirectOperation(node, root))
  ) {
    return true;
  }
  return builtInComputation(node);
}

function builtInComputation(node: ts.CallExpression) {
  const target = node.expression;
  if (ts.isIdentifier(target)) {
    return ["Boolean", "Number", "BigInt", "String"].includes(target.text);
  }
  if (!ts.isPropertyAccessExpression(target)) {
    return false;
  }
  if (ts.isIdentifier(target.expression) && target.expression.text === "Math") {
    return true;
  }
  return target.name.text === "map"
    ? !columnMapper(node)
    : ["filter", "includes", "some", "every", "reduce", "find", "indexOf"].includes(
        target.name.text,
      );
}

function isKey(id: ts.Identifier) {
  const parent = id.parent;
  return (
    (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
    parent.name === id
  );
}

// A token can pass unchanged to the driver. Its JS truthiness, arithmetic or
// loop count is a capture-time guess and must never become a bound parameter.
class SymbolicInputs {
  private readonly allowScalars: boolean;
  public constructor(allowScalars: boolean) {
    this.allowScalars = allowScalars;
  }
  private readonly symbols = new Set<ts.Declaration>();
  private readonly derived = new Map<ts.Declaration, ts.Node>();
  private readonly bindings = new GuardBindings();

  private reference = (node: ts.Node): boolean => {
    if (ts.isTypeNode(node)) {
      return false;
    }
    if (ts.isAwaitExpression(node)) {
      return true;
    }
    if (ts.isIdentifier(node) && !isKey(node)) {
      const decl = declaration(node);
      return !!decl && (this.symbols.has(decl) || this.bindings.localClosure(decl));
    }
    return !!ts.forEachChild(node, this.reference);
  };

  private hazard = (node: ts.Node, root?: ts.Expression): ts.Node | undefined => {
    if (ts.isTypeNode(node) || (this.allowScalars && scalarSubstitution(node))) {
      return undefined;
    }
    if (ts.isIdentifier(node) && !isKey(node)) {
      const decl = declaration(node);
      return decl && this.derived.get(decl);
    }
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      this.reference(node) &&
      (this.bindings.value(node).kind === "count" ||
        (ts.isPropertyAccessExpression(node) &&
          ["length", "rowCount"].includes(node.name.text)))
    ) {
      return node;
    }
    if (this.reference(node) && computed(node, root)) {
      return node;
    }
    return ts.forEachChild(node, (child) => this.hazard(child, root));
  };

  private mark(name: ts.Node, cause?: ts.Node): void {
    if (ts.isIdentifier(name)) {
      const decl = declaration(name);
      if (decl) {
        this.symbols.add(decl);
        const kind = this.bindings.value(name).kind;
        if (
          cause ||
          kind === "count" ||
          (kind === "unsafe" && ts.isBindingElement(name.parent))
        ) {
          this.derived.set(decl, cause ?? name);
        }
      }
      return;
    }
    if (ts.isBindingElement(name)) {
      this.mark(name.name, name.initializer || name.dotDotDotToken ? name : cause);
      return;
    }
    ts.forEachChild(name, (child) => {
      this.mark(child, cause);
    });
  }

  private check(node: ts.Expression, source: ts.SourceFile): void {
    if (this.allowScalars) {
      const expr = unwrapExpression(node);
      if (ts.isCallExpression(expr)) {
        prepareScalarParameters(expr, this.bindings, this.hazard);
      }
    }
    const bad = this.hazard(node, node);
    if (!bad) {
      return;
    }
    const line = source.getLineAndCharacterOfPosition(bad.getStart(source)).line + 1;
    throw new UnfusableBarrierError(
      source.fileName + ":" + String(line),
      "A database-dependent JavaScript computation cannot supply a query during capture. Pass a field directly, express the computation in SQL or hydrate the rows in a separate stage.",
    );
  }

  public observe(stmt: ts.Statement, source: ts.SourceFile): void {
    const visit = (node: ts.Node): void => {
      if (ts.isTypeNode(node)) {
        return;
      }
      if (ts.isAwaitExpression(node)) {
        this.check(node.expression, source);
      } else if (
        ts.isCallExpression(node) &&
        (databaseOperation(node) || isWriteHelper(node) || isPromiseAll(node))
      ) {
        this.check(node, source);
      }
      ts.forEachChild(node, visit);
    };
    visit(stmt);
    if (ts.isReturnStatement(stmt) && stmt.expression && isTrustedReturn(stmt, source)) {
      this.check(stmt.expression, source);
    }
    this.bindings.observe(stmt);
    if (ts.isVariableStatement(stmt)) {
      for (const entry of stmt.declarationList.declarations) {
        if (
          entry.initializer &&
          (this.reference(entry.initializer) || this.reference(entry.name))
        ) {
          this.mark(entry.name, this.hazard(entry.initializer));
        }
      }
    }
    if (!this.reference(stmt)) {
      return;
    }
    const markAssignments = (node: ts.Node): void => {
      const target = assignmentTarget(node);
      if (target) {
        this.mark(target, node);
      }
      if (ts.isVariableDeclaration(node) && !ts.isVariableStatement(stmt)) {
        this.mark(node.name, node);
      }
      if (ts.isFunctionDeclaration(node) && node.name) {
        this.mark(node.name, node);
      }
      ts.forEachChild(node, markAssignments);
    };
    markAssignments(stmt);
  }
}

export function validateSymbolicInputs(
  statements: readonly ts.Statement[],
  source: ts.SourceFile,
  allowScalars = true,
): void {
  const inputs = new SymbolicInputs(allowScalars);
  for (const stmt of statements) {
    inputs.observe(stmt, source);
  }
}
