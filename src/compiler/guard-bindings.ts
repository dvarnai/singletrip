import ts from "typescript";
import { directQuery } from "./direct-query.ts";
import { isPromiseAll } from "./database-operation.ts";
import { directResultKind, inferredMethod } from "./query-wrapper.ts";
import { methodContract } from "./replay-classes.ts";
import { declaration } from "./local-bindings.ts";
import type { GuardValue } from "./types/guard-value.ts";
import type { QueryWrapperValue } from "./types/query-wrapper-value.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

const concrete: GuardValue = { kind: "concrete" };
const unsafe: GuardValue = { kind: "unsafe" };

function fromResult(kind: QueryWrapperValue): GuardValue {
  switch (kind) {
    case "rows":
    case "row":
    case "column":
    case "result":
    case "set":
      return { kind };
    case "projection":
    case "opaque":
    case "input":
    case "array":
      return { kind: "opaque" };
  }
}

function queryResult(expression: ts.Expression, bindings: GuardBindings): GuardValue {
  const expr = unwrapExpression(expression);
  if (!ts.isCallExpression(expr)) {
    return { kind: "opaque" };
  }
  const list = expr.arguments[0];
  if (isPromiseAll(expr) && list && ts.isArrayLiteralExpression(list)) {
    return {
      kind: "batch",
      items: list.elements.map((item) => queryResult(item, bindings)),
    };
  }
  if (directQuery(expr)) {
    return fromResult(directResultKind(expr));
  }
  const { method } = methodContract(expr);
  const known = method && inferredMethod(method);
  if (!known) {
    // A replay contract alone cannot prove that a helper preserves a
    // symbolic input instead of converting it into a JavaScript boolean.
    return bindings.reference(expr) ? unsafe : { kind: "opaque" };
  }
  if (known.items) {
    return { kind: "batch", items: known.items.map(fromResult) };
  }
  return fromResult(known.result);
}

function fromList(value: GuardValue, key: string): GuardValue {
  if (value.kind === "batch") {
    return /^(?:0|[1-9]\d*)$/u.test(key) ? (value.items[Number(key)] ?? unsafe) : unsafe;
  }
  if (value.kind === "rows" || value.kind === "set") {
    if (key === "length" && value.name) {
      return { kind: "count", rows: value.name };
    }
    return key === "0" && value.kind === "rows" ? { kind: "row" } : unsafe;
  }
  return unsafe;
}

function property(value: GuardValue, key: string): GuardValue {
  if (value.kind === "concrete") {
    return concrete;
  }
  if (value.kind === "result") {
    const name = value.name && value.name + ".rows";
    if (key === "rows") {
      return name ? { kind: "rows", name } : { kind: "rows" };
    }
    return key === "rowCount" && name ? { kind: "count", rows: name } : unsafe;
  }
  if (value.kind === "column" || value.kind === "row" || value.kind === "opaque") {
    if (key === "length" || (value.kind === "opaque" && key === "rowCount")) {
      return unsafe;
    }
    return value.kind === "opaque" ? { kind: "opaque" } : { kind: "column" };
  }
  return fromList(value, key);
}

function elementKey(binding: ts.BindingElement, index: number): string | undefined {
  if (ts.isArrayBindingPattern(binding.parent)) {
    return String(index);
  }
  const key = binding.propertyName ?? binding.name;
  return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
}

// A const comparison can be expanded inside a SQL guard if it only uses
// stable values. Never duplicate a call, assignment, or constructor.
function purePredicate(expr: ts.Expression): boolean {
  if (
    !ts.isBinaryExpression(expr) &&
    !(
      ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken
    )
  ) {
    return false;
  }
  function unstable(node: ts.Node): boolean {
    return (
      ts.isCallExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isTaggedTemplateExpression(node) ||
      ts.isAwaitExpression(node) ||
      ts.isPostfixUnaryExpression(node) ||
      ts.isDeleteExpression(node) ||
      (ts.isPrefixUnaryExpression(node) &&
        node.operator !== ts.SyntaxKind.ExclamationToken) ||
      (ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
      !!ts.forEachChild(node, unstable)
    );
  }
  return !unstable(expr);
}

/** Track values only within the current capture. At a stage boundary prior
 * results are ordinary hydrated JavaScript and can be evaluated directly. */
export class GuardBindings {
  private readonly names = new Map<string, GuardValue>();
  private readonly expanding = new Set<ts.Expression>();

  public observe(stmt: ts.Statement): void {
    if (!ts.isVariableStatement(stmt)) {
      // Function-scoped variables escape blocks even if the initializer
      // depends on a path or iteration that capture cannot reproduce.
      const nested = (node: ts.Node): void => {
        if (ts.isFunctionLike(node)) {
          return;
        }
        if (
          ts.isVariableDeclarationList(node) &&
          !(node.flags & ts.NodeFlags.BlockScoped)
        ) {
          for (const entry of node.declarations) {
            this.bind(entry.name, unsafe);
          }
        }
        ts.forEachChild(node, nested);
      };
      nested(stmt);
      return;
    }
    const immutable = !!(stmt.declarationList.flags & ts.NodeFlags.Const);
    for (const entry of stmt.declarationList.declarations) {
      const value =
        immutable && entry.initializer ? this.value(entry.initializer) : unsafe;
      this.bind(entry.name, value);
    }
  }

  private bind(name: ts.BindingName, value: GuardValue): void {
    if (ts.isIdentifier(name)) {
      const named =
        value.kind === "rows" || value.kind === "set" || value.kind === "result";
      this.names.set(name.text, named ? { ...value, name: name.text } : value);
      return;
    }
    for (const [index, element] of name.elements.entries()) {
      if (!ts.isBindingElement(element)) {
        continue;
      }
      const key = elementKey(element, index);
      const child =
        key && !element.initializer && !element.dotDotDotToken
          ? property(value, key)
          : unsafe;
      this.bind(element.name, child);
    }
  }

  public localClosure(decl: ts.Declaration): boolean {
    if (ts.isFunctionDeclaration(decl)) {
      return ts.isBlock(decl.parent);
    }
    if (
      !ts.isVariableDeclaration(decl) ||
      !decl.initializer ||
      !ts.isBlock(decl.parent.parent.parent)
    ) {
      return false;
    }
    // A closure declared before the SELECT can still read later bindings.
    const init = unwrapExpression(decl.initializer);
    return ts.isArrowFunction(init) || ts.isFunctionExpression(init);
  }

  public reference(node: ts.Node): string | undefined {
    if (ts.isAwaitExpression(node)) {
      return "awaited result";
    }
    if (ts.isIdentifier(node)) {
      const binding = this.names.get(node.text);
      const decl = declaration(node);
      if (decl && this.localClosure(decl)) {
        return node.text;
      }
      return binding && binding.kind !== "concrete" ? node.text : undefined;
    }
    if (ts.isTypeNode(node)) {
      return undefined;
    }
    if (ts.isPropertyAccessExpression(node)) {
      return this.reference(node.expression);
    }
    return ts.forEachChild(node, (child) => this.reference(child));
  }

  public value(raw: ts.Expression): GuardValue {
    const expr = unwrapExpression(raw);
    if (ts.isIdentifier(expr)) {
      return this.names.get(expr.text) ?? concrete;
    }
    if (ts.isAwaitExpression(expr)) {
      return queryResult(expr.expression, this);
    }
    if (ts.isPropertyAccessExpression(expr)) {
      return property(this.value(expr.expression), expr.name.text);
    }
    if (ts.isElementAccessExpression(expr)) {
      const key = expr.argumentExpression;
      if (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) {
        return property(this.value(expr.expression), key.text);
      }
    }
    if (!this.reference(expr)) {
      return concrete;
    }
    return purePredicate(expr) ? { kind: "predicate", expression: expr } : unsafe;
  }

  public expand(condition: ts.Expression, lower: () => string | null): string | null {
    if (this.expanding.has(condition) || this.expanding.size >= 12) {
      return null;
    }
    this.expanding.add(condition);
    try {
      return lower();
    } finally {
      this.expanding.delete(condition);
    }
  }
}
