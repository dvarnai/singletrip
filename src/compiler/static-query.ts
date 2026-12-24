import ts from "typescript";
import { classifySqlIntent } from "../core/sql-intent.ts";
import { databaseReceiver } from "./database-receiver.ts";
import { declaration } from "./local-bindings.ts";
import { importedOperator, queryBuilders } from "./query-contracts.ts";
import { resolveReference } from "./relative-declarations.ts";
import { unwrapExpression } from "./unwrap-expression.ts";

const executeTags = new Set(queryBuilders.relational.executeTags);

function constant(node: ts.Node): node is ts.VariableDeclaration {
  return (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    ts.isVariableDeclarationList(node.parent) &&
    !!(node.parent.flags & ts.NodeFlags.Const)
  );
}

function rawArgument(node: ts.Node) {
  const call = node.parent;
  if (
    !ts.isCallExpression(call) ||
    call.arguments[0] !== node ||
    !ts.isPropertyAccessExpression(call.expression) ||
    call.expression.name.text !== "query"
  ) {
    return false;
  }
  const kind = databaseReceiver(call.expression.expression);
  return kind === "client" || kind === "pool";
}

// A const binding is immutable but its object is not. Follow every alias and
// admit only non-escaping uses as a query configuration on a known receiver.
const verified = new WeakMap<ts.VariableDeclaration, boolean>();
function confinedConfig(binding: ts.VariableDeclaration): boolean {
  const known = verified.get(binding);
  if (known !== undefined) {
    return known;
  }
  verified.set(binding, false);
  const name = binding.name;
  const statement = binding.parent.parent;
  if (
    !ts.isIdentifier(name) ||
    !ts.isVariableStatement(statement) ||
    statement.modifiers?.length
  ) {
    return false;
  }
  const escapes = (node: ts.Node): boolean => {
    if (
      ts.isIdentifier(node) &&
      node !== name &&
      node.text === name.text &&
      declaration(node) === binding
    ) {
      let ref: ts.Node = node;
      while (ts.isExpression(ref.parent) && unwrapExpression(ref.parent) === node) {
        ref = ref.parent;
      }
      if (constant(ref.parent) && ref.parent.initializer === ref) {
        return !confinedConfig(ref.parent);
      }
      return !rawArgument(ref);
    }
    return !!ts.forEachChild(node, escapes);
  };
  const result = !escapes(statement.parent);
  verified.set(binding, result);
  return result;
}

function configText(object: ts.ObjectLiteralExpression): ts.Expression | undefined {
  let text: ts.Expression | undefined;
  for (const prop of object.properties) {
    if (
      (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) ||
      (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name))
    ) {
      return undefined;
    }
    if (prop.name.text === "text") {
      if (text) {
        return undefined;
      }
      text = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
    }
  }
  return text;
}

export function staticQueryText(input: ts.Expression): string | undefined {
  const aliases = new Set<ts.VariableDeclaration>();
  let value = unwrapExpression(input);
  let config = false;
  for (;;) {
    if (ts.isStringLiteralLike(value)) {
      return value.text;
    }
    if (!config && ts.isObjectLiteralExpression(value)) {
      const text = configText(value);
      if (
        !text ||
        [...aliases].some(
          (alias) =>
            alias.getSourceFile() !== input.getSourceFile() || !confinedConfig(alias),
        )
      ) {
        return undefined;
      }
      config = true;
      value = unwrapExpression(text);
      continue;
    }
    if (!ts.isIdentifier(value)) {
      return undefined;
    }
    const binding = ts.isShorthandPropertyAssignment(value.parent)
      ? declaration(value)
      : resolveReference(value);
    if (
      !binding ||
      typeof binding === "string" ||
      !constant(binding) ||
      aliases.has(binding) ||
      !binding.initializer
    ) {
      return undefined;
    }
    aliases.add(binding);
    value = unwrapExpression(binding.initializer);
  }
}

export function staticExecute(call: ts.CallExpression): "read" | "write" | null {
  const arg = call.arguments[0];
  if (
    call.arguments.length !== 1 ||
    !arg ||
    !ts.isTaggedTemplateExpression(arg) ||
    !importedOperator(arg.tag, executeTags) ||
    !ts.isNoSubstitutionTemplateLiteral(arg.template)
  ) {
    return null;
  }
  // An interpolation may be an arbitrary SQL fragment, even if it looks like
  // an ordinary identifier. Only a complete, static statement is inferred.
  const kind = classifySqlIntent(arg.template.text);
  return kind === "read" || kind === "write" ? kind : null;
}
