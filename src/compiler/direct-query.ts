import ts from "typescript";
import { stripSqlCommentsAndLiterals } from "../core/sql-token.ts";
import { classifySqlIntent } from "../core/sql-intent.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import { databaseReceiver, isSession } from "./database-receiver.ts";
import { queryBuilders, importedOperator, readConfigs } from "./query-contracts.ts";
import { staticExecute, staticQueryText } from "./static-query.ts";
import { hiddenQueryCallback, rawQueryArguments } from "./query-arguments.ts";

const standaloneConfigs = new Set(queryBuilders.standaloneConfigs);
export function standaloneQuery(node: ts.CallExpression): boolean {
  const target = node.expression;
  const arg = node.arguments[0];
  if (!ts.isPropertyAccessExpression(target) || !arg || target.name.text !== "query") {
    return false;
  }
  const receiver = databaseReceiver(target.expression);
  if (receiver !== "client" && receiver !== "pool") {
    return false;
  }
  if (ts.isCallExpression(arg) && importedOperator(arg.expression, standaloneConfigs)) {
    return true;
  }
  return /^\s*CALL\b/iu.test(stripSqlCommentsAndLiterals(staticQueryText(arg) ?? ""));
}

const BUILDERS = new Set(queryBuilders.chains);

function isRelational(kind: string | null) {
  return kind === "relational" || kind === "relationalClient";
}

function queryKind(node: ts.CallExpression): "read" | "write" | null {
  const arg = node.arguments[0];
  if (!arg || !rawQueryArguments(node) || standaloneQuery(node)) {
    return null;
  }
  if (
    ts.isCallExpression(arg) &&
    importedOperator(arg.expression, readConfigs) &&
    node.arguments.length === 1
  ) {
    return "read";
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
