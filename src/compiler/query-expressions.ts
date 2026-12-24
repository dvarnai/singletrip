import ts from "typescript";
import { databaseOperation, isBuilderChain } from "./database-operation.ts";
import { databaseReceiver } from "./database-receiver.ts";
import { declaration } from "./local-bindings.ts";
import { queryBuilders, sqlExpressions, sqlTags } from "./query-contracts.ts";

function insideDatabaseCall(node: ts.Node, stmt: ts.Statement): boolean {
  let parent = node.parent;
  while (parent !== stmt) {
    if (ts.isCallExpression(parent) && databaseOperation(parent)) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

function importedOperator(
  target: ts.Expression,
  authorized: ReadonlySet<string>,
): boolean {
  if (!ts.isIdentifier(target)) {
    return false;
  }
  const decl = declaration(target);
  if (!decl || !ts.isImportSpecifier(decl) || ts.isTypeOnlyImportDeclaration(decl)) {
    return false;
  }
  const spec = decl.parent.parent.parent.moduleSpecifier;
  return (
    ts.isStringLiteral(spec) &&
    authorized.has(spec.text + ":" + (decl.propertyName ?? decl.name).text)
  );
}

function parameterMethod(
  target: ts.Expression,
  arg: ts.ParameterDeclaration,
  operators: readonly string[],
): boolean {
  return (
    ts.isIdentifier(arg.name) &&
    ts.isPropertyAccessExpression(target) &&
    ts.isIdentifier(target.expression) &&
    declaration(target.expression) === arg &&
    operators.includes(target.name.text)
  );
}

function builderOperator(fn: ts.ArrowFunction, target: ts.Expression): boolean {
  const parent = fn.parent;
  const arg = fn.parameters[0];
  const profile = queryBuilders.builder;
  if (
    !arg ||
    arg.initializer ||
    arg.dotDotDotToken ||
    !ts.isCallExpression(parent) ||
    !ts.isPropertyAccessExpression(parent.expression) ||
    !profile.callbacks.includes(parent.expression.name.text) ||
    !isBuilderChain(parent) ||
    !databaseOperation(parent)
  ) {
    return false;
  }
  return (
    (ts.isIdentifier(target) &&
      ts.isIdentifier(arg.name) &&
      declaration(target) === arg) ||
    parameterMethod(target, arg, profile.operators)
  );
}

function relationalOperator(fn: ts.ArrowFunction, target: ts.Expression): boolean {
  const property = fn.parent;
  const arg = fn.parameters[1];
  const profile = queryBuilders.relational;
  if (
    !arg ||
    arg.initializer ||
    arg.dotDotDotToken ||
    !ts.isPropertyAssignment(property) ||
    !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ||
    !profile.callbacks.includes(property.name.text) ||
    !ts.isObjectLiteralExpression(property.parent)
  ) {
    return false;
  }
  const call = property.parent.parent;
  if (
    !ts.isCallExpression(call) ||
    call.arguments[0] !== property.parent ||
    !ts.isPropertyAccessExpression(call.expression) ||
    !profile.tableReads.includes(call.expression.name.text) ||
    databaseOperation(call) !== "read"
  ) {
    return false;
  }
  return isRelationalParameter(target, arg);
}

function isRelationalParameter(
  target: ts.Expression,
  arg: ts.ParameterDeclaration,
): boolean {
  const profile = queryBuilders.relational;
  if (!ts.isIdentifier(target)) {
    return parameterMethod(target, arg, profile.operators);
  }
  const binding = declaration(target);
  if (
    !binding ||
    !ts.isBindingElement(binding) ||
    binding.parent !== arg.name ||
    !ts.isObjectBindingPattern(arg.name) ||
    binding.initializer ||
    binding.dotDotDotToken
  ) {
    return false;
  }
  const key = binding.propertyName ?? binding.name;
  return ts.isIdentifier(key) && profile.operators.includes(key.text);
}

// A session's step factory builds a descriptor. Only the enclosing mutate()
// performs a database operation and therefore owns the stage classification.
function isMutationStep(node: ts.CallExpression): boolean {
  const target = node.expression;
  if (!ts.isPropertyAccessExpression(target)) {
    return false;
  }
  const owner = target.expression;
  const steps = queryBuilders.mutationSteps;
  if (ts.isCallExpression(owner)) {
    return steps.chains.includes(target.name.text) && isMutationStep(owner);
  }
  if (!ts.isPropertyAccessExpression(owner) || owner.name.text !== "step") {
    return false;
  }
  const kind = databaseReceiver(owner.expression);
  return (
    (kind === "sqlSession" || kind === "relationalSession") &&
    steps[kind].includes(target.name.text)
  );
}

export function isQueryExpression(
  node: ts.CallExpression | ts.TaggedTemplateExpression,
  stmt: ts.Statement,
): boolean {
  if (ts.isTaggedTemplateExpression(node)) {
    return importedOperator(node.tag, sqlTags) && insideDatabaseCall(node, stmt);
  }
  if (importedOperator(node.expression, sqlExpressions) || isMutationStep(node)) {
    return insideDatabaseCall(node, stmt);
  }
  const fn = ts.findAncestor(node, ts.isFunctionLike);
  return (
    !!fn &&
    ts.isArrowFunction(fn) &&
    (builderOperator(fn, node.expression) || relationalOperator(fn, node.expression))
  );
}
