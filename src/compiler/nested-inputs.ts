import ts from "typescript";
import {
  classifyStatementAwaitKind,
  statementUnconditionallyAborts,
} from "./cfg-stage-partitioner.ts";
import {
  databaseOperation,
  isPromiseAll,
  unwrapExpression,
} from "./database-operation.ts";
import { declaration } from "./local-bindings.ts";
import { importedOperator, sqlExpressions } from "./query-contracts.ts";
import { directCall } from "./replay-annotations.ts";
import { assignmentTarget } from "./replay-mutations.ts";

export function flattenedParameters(params: readonly ts.ParameterDeclaration[]) {
  const bindings: ts.Identifier[] = [];
  const collect = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) {
      bindings.push(name);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) {
        collect(element.name);
      }
    }
  };
  for (const param of params) {
    collect(param.name);
  }
  return bindings;
}

function capturesCardinality(key: ts.Node): boolean {
  if (
    !ts.isIdentifier(key) &&
    !ts.isStringLiteralLike(key) &&
    !ts.isNumericLiteral(key)
  ) {
    return true;
  }
  return key.text === "length" || key.text === "rowCount" || /^[1-9]\d*$/u.test(key.text);
}

// Function parameter binding runs before an emitted body can inspect its
// arguments. A length or a missing second element would already be concrete.
export function requiresStandaloneParameters(params: readonly ts.ParameterDeclaration[]) {
  function unsafe(param: ts.BindingElement | ts.ParameterDeclaration): boolean {
    if (
      param.initializer ||
      param.dotDotDotToken ||
      ts.isArrayBindingPattern(param.name)
    ) {
      return true;
    }
    if (
      ts.isBindingElement(param) &&
      capturesCardinality(param.propertyName ?? param.name)
    ) {
      return true;
    }
    return ts.isObjectBindingPattern(param.name) && param.name.elements.some(unsafe);
  }
  return params.some(unsafe);
}

function needsValue(node: ts.Node): boolean {
  if (ts.isCallExpression(node)) {
    return (
      !databaseOperation(node) &&
      !isPromiseAll(node) &&
      !importedOperator(node.expression, sqlExpressions)
    );
  }
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === "length" || node.name.text === "rowCount";
  }
  if (ts.isElementAccessExpression(node)) {
    const key = node.argumentExpression;
    return ts.isIdentifier(key) || capturesCardinality(key);
  }
  return (
    ts.isBinaryExpression(node) ||
    ts.isConditionalExpression(node) ||
    ts.isPrefixUnaryExpression(node) ||
    ts.isPostfixUnaryExpression(node) ||
    ts.isSpreadElement(node) ||
    ts.isSpreadAssignment(node) ||
    ts.isTypeOfExpression(node) ||
    ts.isTemplateExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isFunctionLike(node) ||
    ts.isComputedPropertyName(node)
  );
}

function isName(node: ts.Identifier) {
  const parent = node.parent;
  return (
    (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
    parent.name === node
  );
}

class NestedInputs {
  public readonly required = new Set<number>();
  private readonly params = new Map<ts.Declaration, number>();
  private readonly sources = new Map<
    ts.Declaration,
    { value: ts.Node; computed: boolean }[]
  >();
  private readonly visited = new Map<ts.Node, boolean>();

  public constructor(params: readonly ts.ParameterDeclaration[]) {
    for (const [index, name] of flattenedParameters(params).entries()) {
      const decl = declaration(name);
      if (decl) {
        this.params.set(decl, index);
      }
    }
  }

  private alias(target: ts.Node, value: ts.Node, computed: boolean): void {
    if (ts.isIdentifier(target)) {
      const decl = declaration(target);
      if (decl) {
        const values = this.sources.get(decl) ?? [];
        values.push({ value, computed });
        this.sources.set(decl, values);
      }
      return;
    }
    if (ts.isBindingElement(target)) {
      const key = target.propertyName ?? target.name;
      const count = ts.isArrayBindingPattern(target.parent)
        ? target.parent.elements[0] !== target
        : capturesCardinality(key);
      this.alias(
        target.name,
        value,
        computed || count || !!target.initializer || !!target.dotDotDotToken,
      );
      return;
    }
    ts.forEachChild(target, (child) => {
      this.alias(
        child,
        value,
        computed ||
          !(ts.isArrayBindingPattern(target) || ts.isObjectBindingPattern(target)),
      );
    });
  }

  public observe(stmt: ts.Statement): void {
    const collect = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name) {
        this.alias(node.name, node, true);
      }
      if (ts.isVariableDeclaration(node)) {
        if (ts.isVariableStatement(stmt) && node.initializer) {
          this.alias(node.name, node.initializer, false);
        } else {
          this.alias(node.name, stmt, true);
        }
      }
      const target = assignmentTarget(node);
      if (target) {
        // A loop's cardinality and a branch's condition can affect the
        // assigned value without occurring on the assignment's right side.
        this.alias(target, stmt, true);
      }
      ts.forEachChild(node, collect);
    };
    collect(stmt);
  }

  private visit(node: ts.Node, computed: boolean): void {
    const previous = this.visited.get(node);
    if (ts.isTypeNode(node) || previous === true || previous === computed) {
      return;
    }
    this.visited.set(node, computed);
    if (ts.isIdentifier(node) && !isName(node)) {
      const decl = declaration(node);
      if (decl) {
        const slot = this.params.get(decl);
        if (computed && slot !== undefined) {
          this.required.add(slot);
        }
        for (const source of this.sources.get(decl) ?? []) {
          this.visit(source.value, computed || source.computed);
        }
      }
      return;
    }
    if (ts.isAwaitExpression(node)) {
      const operation = unwrapExpression(node.expression);
      if (ts.isCallExpression(operation) && !databaseOperation(operation)) {
        this.visit(operation, true);
      }
      return;
    }
    const next = computed || needsValue(node);
    ts.forEachChild(node, (child) => {
      this.visit(child, next);
    });
  }

  public query(stmt: ts.Statement): void {
    const root = directCall(stmt);
    const scan = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        (node === root || databaseOperation(node) || ts.isAwaitExpression(node.parent))
      ) {
        for (const arg of node.arguments) {
          this.visit(arg, false);
        }
      }
      ts.forEachChild(node, scan);
    };
    scan(stmt);
  }

  public guard(stmt: ts.IfStatement): void {
    if (stmt.elseStatement || !statementUnconditionallyAborts(stmt.thenStatement)) {
      return;
    }
    const expr = unwrapExpression(stmt.expression);
    this.visit(
      ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken
        ? expr.operand
        : expr,
      false,
    );
  }
}

// Indices match the flattened argument list emitted for compiled plans.
export function concreteInputIndices(
  params: readonly ts.ParameterDeclaration[],
  statements: readonly ts.Statement[],
): readonly number[] {
  const source = params[0]?.getSourceFile();
  if (!source) {
    return [];
  }
  const nested = new NestedInputs(params);
  for (const stmt of statements) {
    nested.observe(stmt);
  }
  for (const stmt of statements) {
    const kind = classifyStatementAwaitKind(stmt, source);
    if (kind === "read" || kind === "write") {
      nested.query(stmt);
    } else if (ts.isIfStatement(stmt)) {
      nested.guard(stmt);
    }
  }
  return [...nested.required].sort((a, b) => a - b);
}
