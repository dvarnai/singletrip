import ts from "typescript";
import { classifySqlIntent } from "../core/sql-intent.ts";
import { unwrapExpression } from "./unwrap-expression.ts";
import { databaseReceiver, isSession } from "./database-receiver.ts";
import { queryBuilders } from "./query-contracts.ts";

const BUILDERS = new Set(queryBuilders.chains);

function isRelational(kind: string | null) {
  return kind === "relational" || kind === "relationalClient";
}

export function queryKind(arg: ts.Expression | undefined): "read" | "write" {
  if (arg && ts.isObjectLiteralExpression(arg)) {
    const field = arg.properties.find(
      (prop) =>
        ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
        prop.name.text === "text",
    );
    return queryKind(
      field && ts.isPropertyAssignment(field) ? field.initializer : undefined,
    );
  }
  const value = arg && ts.isTaggedTemplateExpression(arg) ? arg.template : arg;
  // A tagged SQL template binds values. Plain template substitutions can
  // replace arbitrary SQL, so only classify complete static text there.
  const text =
    value && ts.isStringLiteralLike(value)
      ? value.text
      : arg &&
          ts.isTaggedTemplateExpression(arg) &&
          value &&
          ts.isTemplateExpression(value)
        ? value.head.text +
          value.templateSpans.map((span) => " $1 " + span.literal.text).join("")
        : "";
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
  if (ts.isCallExpression(owner)) {
    return BUILDERS.has(name) ? directQuery(owner) : null;
  }
  const receiver = databaseReceiver(target.expression);
  if (name === "mutate" && isSession(receiver)) {
    return "write";
  }
  if (name === "query" && (receiver === "client" || receiver === "pool")) {
    return queryKind(node.arguments[0]);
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
