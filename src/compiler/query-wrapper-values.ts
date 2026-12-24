import ts from "typescript";
import { databaseReceiver, instanceClass } from "./database-receiver.ts";
import { importedOperator, sqlExpressions, sqlTags } from "./query-contracts.ts";
import type { QueryWrapperValue } from "./types/query-wrapper-value.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

function isField(key: string) {
  // These names have special behavior on symbolic rows and thenables.
  return key !== "then" && key !== "toJSON" && key !== "__proto__";
}

export function columnMapper(call: ts.CallExpression): boolean {
  const fn = call.arguments[0];
  if (
    call.arguments.length !== 1 ||
    !fn ||
    !ts.isArrowFunction(fn) ||
    fn.modifiers?.length ||
    fn.parameters.length !== 1 ||
    ts.isBlock(fn.body)
  ) {
    return false;
  }
  const param = fn.parameters[0];
  if (!param || param.initializer || param.dotDotDotToken) {
    return false;
  }
  return mapsField(param.name, unwrapExpression(fn.body));
}

function mapsField(name: ts.BindingName, body: ts.Expression): boolean {
  if (ts.isIdentifier(name)) {
    return (
      ts.isPropertyAccessExpression(body) &&
      ts.isIdentifier(body.expression) &&
      body.expression.text === name.text &&
      isField(body.name.text)
    );
  }
  if (!ts.isObjectBindingPattern(name) || name.elements.length !== 1) {
    return false;
  }
  const field = name.elements[0];
  if (
    !field ||
    field.initializer ||
    field.dotDotDotToken ||
    !ts.isIdentifier(field.name)
  ) {
    return false;
  }
  const key = field.propertyName ?? field.name;
  return (
    ts.isIdentifier(key) &&
    isField(key.text) &&
    ts.isIdentifier(body) &&
    body.text === field.name.text
  );
}

function property(
  value: QueryWrapperValue | null,
  key: string,
): QueryWrapperValue | null {
  if (value === "result" && key === "rows") {
    return "rows";
  }
  if (value === "row" && isField(key)) {
    return "column";
  }
  return value === "input" ? "input" : null;
}

function mappedRows(expr: ts.Expression): ts.Expression | null {
  return ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === "map" &&
    !ts.isOptionalChain(expr) &&
    columnMapper(expr)
    ? expr.expression.expression
    : null;
}

/** Track immutable names within a straight-line method. No nested scopes are
 * accepted except a mapper whose body is checked against its own parameter. */
export class QueryWrapperValues {
  private readonly locals = new Map<string, QueryWrapperValue>();
  private readonly tuples = new Map<string, readonly QueryWrapperValue[]>();

  public tuple(expression: ts.Expression): readonly QueryWrapperValue[] | undefined {
    const expr = unwrapExpression(expression);
    return ts.isIdentifier(expr) ? this.tuples.get(expr.text) : undefined;
  }

  public declareTuple(
    name: ts.BindingName,
    items: readonly QueryWrapperValue[],
  ): boolean {
    if (ts.isIdentifier(name)) {
      this.tuples.set(name.text, items);
      return this.declareBinding(name, "projection");
    }
    return (
      ts.isArrayBindingPattern(name) &&
      name.elements.length > 0 &&
      name.elements.every((item, index) => {
        const value = items[index];
        return (
          !!value &&
          ts.isBindingElement(item) &&
          !item.dotDotDotToken &&
          !item.initializer &&
          this.declareBinding(item.name, value)
        );
      })
    );
  }

  public declareBinding(name: ts.BindingName, value: QueryWrapperValue): boolean {
    if (ts.isIdentifier(name)) {
      if (this.locals.has(name.text)) {
        return false;
      }
      this.locals.set(name.text, value);
      return true;
    }
    const item = name.elements[0];
    if (
      name.elements.length !== 1 ||
      !item ||
      !ts.isBindingElement(item) ||
      item.dotDotDotToken ||
      item.initializer
    ) {
      return false;
    }
    if (ts.isArrayBindingPattern(name)) {
      return value === "rows" && this.declareBinding(item.name, "row");
    }
    const key = item.propertyName ?? item.name;
    if (!ts.isIdentifier(key)) {
      return false;
    }
    const field = property(value, key.text);
    return !!field && this.declareBinding(item.name, field);
  }

  public argument(expr: ts.Expression): boolean {
    const value = this.inspect(expr);
    return (
      value === "input" || value === "array" || value === "column" || value === "set"
    );
  }

  private object(expr: ts.ObjectLiteralExpression): QueryWrapperValue | null {
    let projected = false;
    for (const prop of expr.properties) {
      if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) {
        return null;
      }
      if (
        (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) ||
        !isField(prop.name.text) ||
        (ts.isShorthandPropertyAssignment(prop) && prop.objectAssignmentInitializer)
      ) {
        return null;
      }
      const value = this.inspect(
        ts.isPropertyAssignment(prop) ? prop.initializer : prop.name,
      );
      if (!value) {
        return null;
      }
      projected ||= value !== "input" && value !== "array";
    }
    return projected ? "projection" : "input";
  }

  private operator(expr: ts.CallExpression | ts.TaggedTemplateExpression): boolean {
    if (ts.isCallExpression(expr)) {
      return (
        importedOperator(expr.expression, sqlExpressions) &&
        expr.arguments.every((arg) => this.argument(arg))
      );
    }
    return (
      importedOperator(expr.tag, sqlTags) &&
      (ts.isNoSubstitutionTemplateLiteral(expr.template) ||
        expr.template.templateSpans.every((span) => this.argument(span.expression)))
    );
  }

  private input(expr: ts.Expression): QueryWrapperValue | null {
    if (ts.isIdentifier(expr)) {
      return this.locals.get(expr.text) ?? "input";
    }
    if (
      ts.isLiteralExpression(expr) ||
      expr.kind === ts.SyntaxKind.TrueKeyword ||
      expr.kind === ts.SyntaxKind.FalseKeyword ||
      expr.kind === ts.SyntaxKind.NullKeyword
    ) {
      return "input";
    }
    if (ts.isArrayLiteralExpression(expr)) {
      return expr.elements.every((item) => this.argument(item)) ? "array" : null;
    }
    if (ts.isObjectLiteralExpression(expr)) {
      return this.object(expr);
    }
    if (ts.isCallExpression(expr) || ts.isTaggedTemplateExpression(expr)) {
      return this.operator(expr) ? "input" : null;
    }
    return null;
  }

  public inspect(
    expression: ts.Expression,
    query?: (call: ts.CallExpression) => QueryWrapperValue | null,
  ): QueryWrapperValue | null {
    const expr = unwrapExpression(expression);
    if (ts.isAwaitExpression(expr) && query) {
      const call = unwrapExpression(expr.expression);
      return ts.isCallExpression(call) ? query(call) : null;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      if (
        expr.expression.kind === ts.SyntaxKind.ThisKeyword &&
        (databaseReceiver(expr) || instanceClass(expr))
      ) {
        return "input";
      }
      return property(this.inspect(expr.expression, query), expr.name.text);
    }
    if (ts.isElementAccessExpression(expr)) {
      return this.element(expr, query);
    }
    if (
      ts.isBinaryExpression(expr) &&
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      expr.right.kind === ts.SyntaxKind.NullKeyword
    ) {
      const value = this.inspect(expr.left, query);
      return value === "row" || value === "column" ? value : null;
    }
    const mapped = mappedRows(expr);
    if (mapped) {
      return this.inspect(mapped, query) === "rows" ? "set" : null;
    }
    return this.input(expr);
  }

  private element(
    expr: ts.ElementAccessExpression,
    query?: (call: ts.CallExpression) => QueryWrapperValue | null,
  ): QueryWrapperValue | null {
    const index = expr.argumentExpression;
    if (!ts.isNumericLiteral(index)) {
      return null;
    }
    const items = this.tuple(expr.expression);
    if (items) {
      return items[Number(index.text)] ?? null;
    }
    return index.text === "0" && this.inspect(expr.expression, query) === "rows"
      ? "row"
      : null;
  }
}
