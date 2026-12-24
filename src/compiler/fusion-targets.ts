import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import { databaseOperation, unwrapExpression } from "./database-operation.ts";
import {
  decoratorStages,
  directiveStages,
  isFusionDirective,
  rejectOptIn,
} from "./fusion-opt-in.ts";
import { isFusedDecorator, replayDecorator } from "./replay-decorators.ts";
import type { FusionTarget } from "./types/fusion-target.ts";

function isCandidate(node: ts.Node): node is FusionTarget["fnNode"] {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node)
  );
}

// Parentheses and type-only syntax do not change who owns a function.
function ownerOf(node: ts.Node): ts.Node {
  let parent = node.parent;
  while (
    ts.isParenthesizedExpression(parent) ||
    ts.isAsExpression(parent) ||
    ts.isSatisfiesExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isTypeAssertionExpression(parent)
  ) {
    parent = parent.parent;
  }
  return parent;
}

function isModuleBinding(node: ts.Node): boolean {
  const parent = ownerOf(node);
  if (ts.isSourceFile(parent) || ts.isExportAssignment(parent)) {
    return true;
  }
  if (ts.isPropertyAssignment(parent) || ts.isObjectLiteralExpression(parent)) {
    return isModuleBinding(parent);
  }
  return (
    ts.isVariableDeclaration(parent) &&
    ts.isVariableDeclarationList(parent.parent) &&
    ts.isVariableStatement(parent.parent.parent) &&
    ts.isSourceFile(parent.parent.parent.parent)
  );
}

function classOwner(fn: FusionTarget["fnNode"]): ts.ClassLikeDeclaration | undefined {
  const owner = ownerOf(fn);
  if (ts.isPropertyDeclaration(owner)) {
    return owner.parent;
  }
  return ts.isClassLike(owner) ? owner : undefined;
}

function className(node: ts.ClassLikeDeclaration): string {
  const parent = ownerOf(node);
  return (
    node.name?.text ??
    (ts.isVariableDeclaration(parent) ? parent.name.getText() : "AnonymousClass")
  );
}

function targetName(fn: FusionTarget["fnNode"]): string {
  const owner = ownerOf(fn);
  const cls = classOwner(fn);
  const name =
    ts.isVariableDeclaration(owner) ||
    ts.isPropertyDeclaration(owner) ||
    ts.isPropertyAssignment(owner)
      ? owner.name.getText()
      : fn.name?.getText();
  if (cls && name) {
    return className(cls) + "." + name;
  }
  return name ?? (ts.isExportAssignment(owner) ? "default" : "handler");
}

function isAsync(fn: FusionTarget["fnNode"]): boolean {
  return !!(ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Async);
}

function optIn(
  fn: FusionTarget["fnNode"],
  inherited: number | null,
): FusionTarget | string {
  const body = fn.body;
  const directive = body && ts.isBlock(body) ? directiveStages(body) : null;
  const decorator = ts.isMethodDeclaration(fn) ? decoratorStages(fn) : null;
  const contract = ts.isMethodDeclaration(fn) ? replayDecorator(fn) : null;
  const explicit = directive ?? decorator;
  const asyncFn = isAsync(fn);
  if (explicit === null) {
    if (contract) {
      return (
        (contract === "barrier" ? "@barrier" : "@replayable") +
        " declares a helper with its own execution contract."
      );
    }
    if (!asyncFn) {
      return "Synchronous helpers are outside class and module fusion.";
    }
    if (inherited === null) {
      return 'No @fused or "use singletrip" opt-in applies.';
    }
  }
  if (contract === "barrier") {
    rejectOptIn(fn, "An @barrier method cannot also be fused.");
  }
  if (directive !== null && decorator !== null && directive !== decorator) {
    rejectOptIn(fn, "Use a single maxStages value for the decorator and directive.");
  }
  return prepareTarget(fn, explicit ?? inherited ?? 1, directive !== null);
}

function conciseReturn(
  fn: FusionTarget["fnNode"],
  body: ts.Expression,
): ts.ReturnStatement {
  const expr = unwrapExpression(body);
  const call = ts.isAwaitExpression(expr) ? unwrapExpression(expr.expression) : expr;
  if (!ts.isCallExpression(call) || !databaseOperation(call)) {
    rejectOptIn(
      fn,
      "Use a block body for an async arrow unless it directly returns a recognized query.",
    );
  }
  // Analyze an implicit return over the original expression span. Keep the
  // parsed tree intact so receiver resolution and source locations still work.
  return ts.setTextRange(ts.factory.createReturnStatement(body), body);
}

function prepareTarget(
  fn: FusionTarget["fnNode"],
  maxStages: number,
  skipFirstDirectiveStmt: boolean,
): FusionTarget {
  const body = fn.body;
  if (!isAsync(fn) || fn.asteriskToken) {
    rejectOptIn(
      fn,
      "Fusion requires an async function or method. Move the opt-in to a non-generator async implementation.",
    );
  }
  if (!body) {
    rejectOptIn(
      fn,
      "Fusion needs a function body. Move the opt-in to the implementation.",
    );
  }
  return {
    fnNode: fn,
    body,
    statements: ts.isBlock(body)
      ? body.statements.slice(skipFirstDirectiveStmt ? 1 : 0)
      : [conciseReturn(fn, body)],
    useThis: !ts.isArrowFunction(fn) || ts.isPropertyDeclaration(ownerOf(fn)),
    targetName: targetName(fn),
    maxStages,
  };
}

function checkUnsupportedMarker(node: ts.Node): void {
  if (
    ts.isDecorator(node) &&
    !ts.isClassLike(node.parent) &&
    !ts.isMethodDeclaration(node.parent) &&
    isFusedDecorator(node)
  ) {
    rejectOptIn(
      node,
      'Use @fused on a class or async method. For an async field put "use singletrip" first in its block body.',
    );
  }
  if (
    isFusionDirective(node) &&
    !ts.isSourceFile(node.parent) &&
    !(
      ts.isBlock(node.parent) &&
      isCandidate(node.parent.parent) &&
      node.parent.parent.body === node.parent
    )
  ) {
    rejectOptIn(
      node,
      'Put "use singletrip" first in a module or directly in an async function body.',
    );
  }
}

export function visitFusionTargets(
  source: ts.SourceFile,
  handlers: {
    readonly compile: (target: FusionTarget) => void;
    readonly skip: (node: ts.Node, name: string, reason: string) => void;
    readonly reject: (name: string, error: UnfusableBarrierError) => void;
  },
): void {
  let fileStages: number | null = null;
  const classes = new Map<ts.ClassLikeDeclaration, number>();
  const pending = new Map<ts.Node, string>();
  const visit = (node: ts.Node, insideTarget: boolean): void => {
    let name = "<module>";
    let nested = insideTarget;
    try {
      if (ts.isSourceFile(node)) {
        fileStages = directiveStages(node);
        if (fileStages !== null) {
          pending.set(node, name);
        }
      } else if (ts.isClassLike(node)) {
        name = className(node);
        const stages = decoratorStages(node);
        if (stages !== null) {
          classes.set(node, stages);
          pending.set(node, name);
        }
      } else if (isCandidate(node)) {
        name = targetName(node);
        const cls = classOwner(node);
        const fromModule = fileStages !== null && isModuleBinding(cls ?? node);
        const inherited = (cls && classes.get(cls)) ?? (fromModule ? fileStages : null);
        const asyncFn = isAsync(node);
        if (asyncFn) {
          if (cls) {
            pending.delete(cls);
          }
          if (fromModule) {
            pending.delete(source);
          }
        }
        const target = optIn(node, inherited);
        if (typeof target !== "string") {
          if (insideTarget) {
            rejectOptIn(
              node,
              "Move nested fusion targets outside the enclosing fused function.",
            );
          }
          nested = true;
          handlers.compile(target);
        } else if (asyncFn || inherited !== null) {
          handlers.skip(node, name, target);
        }
      } else {
        checkUnsupportedMarker(node);
      }
    } catch (error) {
      if (!(error instanceof UnfusableBarrierError)) {
        throw error;
      }
      handlers.reject(name, error);
    }
    ts.forEachChild(node, (child) => {
      visit(child, nested);
    });
  };
  visit(source, false);
  for (const [node, name] of pending) {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    handlers.reject(
      name,
      new UnfusableBarrierError(
        source.fileName + ":" + String(line),
        "No async fusion target found. Opt in a class with async methods or a top-level async function.",
      ),
    );
  }
}
