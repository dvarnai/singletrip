import ts from "typescript";
import { databaseReceiver } from "./database-receiver.ts";
import { directQuery } from "./direct-query.ts";
import { isGlobal } from "./local-bindings.ts";
import { safeBuilderQuery } from "./query-wrapper-builder.ts";
import { QueryWrapperValues } from "./query-wrapper-values.ts";
import { decoratorName } from "./replay-decorators.ts";
import { methodContract } from "./replay-classes.ts";
import type { InferredQueryMethod } from "./types/inferred-query-method.ts";
import type { QueryWrapperValue } from "./types/query-wrapper-value.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import { firstGetterRead } from "./visible-getter.ts";

function plainReceiver(owner: ts.Expression): boolean {
  let base = owner;
  while (ts.isPropertyAccessExpression(base) && !ts.isOptionalChain(base)) {
    base = base.expression;
  }
  return ts.isIdentifier(base) || base.kind === ts.SyntaxKind.ThisKeyword;
}

function safeReceiver(owner: ts.Expression): boolean {
  // A known factory can bind a session outside a workflow. Constructing it
  // here would repeat the factory and every call inside its arguments.
  if (!plainReceiver(owner)) {
    return false;
  }
  const receiver = databaseReceiver(owner);
  if (
    receiver === "client" ||
    receiver === "relational" ||
    receiver === "sqlSession" ||
    receiver === "relationalSession"
  ) {
    return true;
  }
  return (
    ts.isPropertyAccessExpression(owner) &&
    ts.isPropertyAccessExpression(owner.expression) &&
    owner.expression.name.text === "query" &&
    databaseReceiver(owner.expression.expression) === "relational"
  );
}

function plainCall(call: ts.CallExpression, values: QueryWrapperValues): boolean {
  return (
    !ts.isOptionalChain(call) &&
    ts.isPropertyAccessExpression(call.expression) &&
    !ts.isOptionalChain(call.expression) &&
    call.arguments.every((arg) => values.argument(arg))
  );
}

function simpleQuery(call: ts.CallExpression, values: QueryWrapperValues): boolean {
  let cursor = call;
  while (plainCall(cursor, values) && ts.isPropertyAccessExpression(cursor.expression)) {
    const target = cursor.expression;
    const owner = target.expression;
    if (ts.isCallExpression(owner)) {
      cursor = owner;
      continue;
    }
    if (databaseReceiver(owner) === "builder") {
      return plainReceiver(owner) && safeBuilderQuery(call);
    }
    if (target.name.text === "query" && cursor !== call) {
      return false;
    }
    return safeReceiver(owner);
  }
  return false;
}

export function directResultKind(call: ts.CallExpression): QueryWrapperValue {
  const target = call.expression;
  if (!ts.isPropertyAccessExpression(target) || target.name.text === "mutate") {
    return "opaque";
  }
  if (
    target.name.text === "query" ||
    (target.name.text === "execute" && !ts.isCallExpression(target.expression))
  ) {
    return "result";
  }
  return ["findFirst", "executeTakeFirst", "executeTakeFirstOrThrow"].includes(
    target.name.text,
  )
    ? "row"
    : "rows";
}

function promiseAll(call: ts.CallExpression): boolean {
  const target = call.expression;
  return (
    ts.isPropertyAccessExpression(target) &&
    ts.isIdentifier(target.expression) &&
    target.expression.text === "Promise" &&
    target.name.text === "all" &&
    isGlobal(target.expression)
  );
}

const cache = new WeakMap<ts.MethodDeclaration, InferredQueryMethod | null>();
const failures = new WeakMap<ts.MethodDeclaration, string>();

// A repository call occupies one position in the outer stage, so it must
// describe reads or one terminal write, never both.
class WrapperInspector {
  private operation: "read" | "write" | null = null;
  private readonly values = new QueryWrapperValues();
  private readonly method: ts.MethodDeclaration;

  public constructor(method: ts.MethodDeclaration) {
    this.method = method;
  }

  private reject(node: ts.Node, reason: string): null {
    if (!failures.has(this.method)) {
      const file = node.getSourceFile();
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      failures.set(
        this.method,
        `Cannot infer ${this.method.name.getText()} at ${file.fileName}:${String(line)}. ${reason}`,
      );
    }
    return null;
  }

  private single(call: ts.CallExpression): InferredQueryMethod | null {
    const operation = directQuery(call);
    if (operation) {
      return simpleQuery(call, this.values)
        ? { operation, result: directResultKind(call) }
        : this.reject(
            call,
            "Check the receiver, query arguments and callbacks. Pass driver values as an array literal or a local const array.",
          );
    }
    const target = call.expression;
    if (
      !ts.isPropertyAccessExpression(target) ||
      !plainCall(call, this.values) ||
      !plainReceiver(target.expression)
    ) {
      return this.reject(
        call,
        "Use a direct method on a known receiver with plain data arguments.",
      );
    }
    const { method, contract } = methodContract(call);
    if (!method || contract === "barrier") {
      return this.reject(
        call,
        `The call to ${target.name.text} is not a visible query method.`,
      );
    }
    const delegated = inferredMethod(method);
    if (!delegated) {
      failures.set(
        this.method,
        failures.get(method) ?? "Recursive repository delegation cannot be inferred.",
      );
      return null;
    }
    return contract === "write" ? { ...delegated, operation: "write" } : delegated;
  }

  private parallel(call: ts.CallExpression): InferredQueryMethod | null {
    const list = call.arguments[0];
    if (
      ts.isOptionalChain(call) ||
      call.arguments.length !== 1 ||
      !list ||
      !ts.isArrayLiteralExpression(list) ||
      !list.elements.length
    ) {
      return this.reject(
        call,
        "Use Promise.all with a nonempty array literal of read calls.",
      );
    }
    const items: QueryWrapperValue[] = [];
    for (const element of list.elements) {
      const query = unwrapExpression(element);
      const item = ts.isCallExpression(query) && this.single(query);
      if (!item || item.operation !== "read") {
        return this.reject(
          element,
          "Only direct reads can be combined in a repository Promise.all.",
        );
      }
      items.push(item.result);
    }
    return { operation: "read", result: "projection", items };
  }

  private query(call: ts.CallExpression): InferredQueryMethod | null {
    const query = promiseAll(call) ? this.parallel(call) : this.single(call);
    if (!query) {
      return null;
    }
    if (this.operation === "write" || (this.operation && query.operation === "write")) {
      return this.reject(
        call,
        "Expose reads and writes as separate operations in the workflow.",
      );
    }
    this.operation = query.operation;
    return query;
  }

  private expression(expression: ts.Expression, terminal: boolean) {
    const expr = unwrapExpression(expression);
    const call = ts.isAwaitExpression(expr) ? unwrapExpression(expr.expression) : expr;
    if (
      ts.isCallExpression(call) &&
      (expr !== call || terminal) &&
      (promiseAll(call) || directQuery(call) || methodContract(call).method)
    ) {
      return this.query(call);
    }
    const result = this.values.inspect(
      expr,
      (query) => this.query(query)?.result ?? null,
    );
    if (!result) {
      return this.reject(
        expr,
        "Use an unconditional awaited query or a direct row or column projection.",
      );
    }
    const items = this.values.tuple(expr);
    return { result, ...(items ? { items } : {}) };
  }

  private declaration(decl: ts.VariableDeclaration): boolean {
    const value = decl.initializer && this.expression(decl.initializer, false);
    if (!value) {
      return false;
    }
    return value.items
      ? this.values.declareTuple(decl.name, value.items)
      : this.values.declareBinding(decl.name, value.result);
  }

  public inspect(): InferredQueryMethod | null {
    const method = this.method;
    if (
      !method.body ||
      method.asteriskToken ||
      ts.getDecorators(method)?.some((dec) => decoratorName(dec) !== "replayable") ||
      method.parameters.some((p) => !!p.initializer || !ts.isIdentifier(p.name))
    ) {
      return this.reject(
        method,
        "Use a concrete method with simple parameters and no additional decorators.",
      );
    }
    const getter = firstGetterRead(method.body);
    if (getter) {
      return this.reject(
        getter,
        "Read the getter outside fusion and pass its value as a plain argument.",
      );
    }
    const statements = method.body.statements;
    for (const stmt of statements) {
      if (ts.isReturnStatement(stmt) && stmt === statements.at(-1) && stmt.expression) {
        const value = this.expression(stmt.expression, true);
        if (
          !value ||
          value.result === "input" ||
          value.result === "array" ||
          !this.operation
        ) {
          return this.reject(
            stmt,
            "Return a query or a supported projection of its results.",
          );
        }
        return { ...value, operation: this.operation };
      }
      if (
        !ts.isVariableStatement(stmt) ||
        !(stmt.declarationList.flags & ts.NodeFlags.Const)
      ) {
        return this.reject(
          stmt,
          "Only const declarations and an unconditional final return are supported.",
        );
      }
      for (const decl of stmt.declarationList.declarations) {
        if (!this.declaration(decl)) {
          return this.reject(
            decl,
            "Use simple const bindings without defaults or rest elements.",
          );
        }
      }
    }
    return this.reject(method, "Return a query or its result explicitly.");
  }
}

export function inferredMethod(method: ts.MethodDeclaration): InferredQueryMethod | null {
  const known = cache.get(method);
  if (known !== undefined) {
    return known;
  }
  // An in-progress method is deliberately unavailable to recursive callers.
  cache.set(method, null);
  const result = new WrapperInspector(method).inspect();
  cache.set(method, result);
  return result;
}

export function wrapperRejection(method: ts.MethodDeclaration): string | undefined {
  inferredMethod(method);
  return failures.get(method);
}

export function inferQueryMethod(method: ts.MethodDeclaration): "read" | "write" | null {
  return inferredMethod(method)?.operation ?? null;
}
