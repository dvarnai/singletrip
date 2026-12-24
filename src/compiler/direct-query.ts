import ts from "typescript";
import { classifySqlIntent } from "../core/sql-intent.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import { databaseReceiver, isSession } from "./database-receiver.ts";
import { queryBuilders } from "./query-contracts.ts";
import { staticExecute, staticQueryText } from "./static-query.ts";
import { hiddenQueryCallback, rawQueryArguments } from "./query-arguments.ts";

const BUILDERS = new Set(queryBuilders.chains);

function isRelational(kind: string | null) {
  return kind === "relational" || kind === "relationalClient";
}

function queryKind(node: ts.CallExpression): "read" | "write" | null {
  const arg = node.arguments[0];
  if (!arg || !rawQueryArguments(node)) {
    return null;
  }
  const text = staticQueryText(arg) ?? "";
  return classifySqlIntent(text) === "read" ? "read" : "write";
}

function isTableQuery(receiver: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(receiver)) {
    return false;
  }
  const query = receiver.expression;
  return (
    ts.isPropertyAccessExpression(query) &&
    query.name.text === "query" &&
    isRelational(databaseReceiver(query.expression))
  );
}

export function directQuery(node: ts.CallExpression): "read" | "write" | null {
  const target = unwrapExpression(node.expression);
  if (!ts.isPropertyAccessExpression(target)) {
    return null;
  }
  const name = target.name.text;
  const owner = unwrapExpression(target.expression);
  if (hiddenQueryCallback(node, name)) {
    return null;
  }
  if (ts.isCallExpression(owner)) {
    return BUILDERS.has(name) ? directQuery(owner) : null;
  }
  const receiver = databaseReceiver(target.expression);
  if (name === "mutate" && isSession(receiver)) {
    return "write";
  }
  if (name === "query" && (receiver === "client" || receiver === "pool")) {
    return queryKind(node);
  }
  if (name === "execute" && isRelational(receiver)) {
    return staticExecute(node);
  }
  const profile =
    receiver === "builder"
      ? queryBuilders.builder
      : isRelational(receiver)
        ? queryBuilders.relational
        : undefined;
  if (profile?.reads.includes(name)) {
    return "read";
  }
  if (profile?.writes.includes(name)) {
    return "write";
  }
  if (queryBuilders.relational.tableReads.includes(name) && isTableQuery(owner)) {
    return "read";
  }
  return null;
}
