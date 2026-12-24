import ts from "typescript";
import { rejectOptIn } from "./fusion-opt-in.ts";
import { localBindings } from "./local-bindings.ts";
import type { FusionTarget } from "./types/fusion-target.ts";

const runtimeImports = ["__stExecFuse", "__stGuard", "__stAssertStandalone"];
const callbackParameters = ["__st", "_this", "_args"];

function binding(name: string, node: ts.Node) {
  return localBindings(node.getSourceFile()).resolveName(
    name,
    node,
    ts.SymbolFlags.Value | ts.SymbolFlags.Alias,
    false,
  )?.declarations?.[0];
}

function reject(node: ts.Node, name: string): never {
  rejectOptIn(
    node,
    'Rename the binding "' +
      name +
      '" to avoid a collision with a generated fusion helper.',
  );
}

// Only shorthand property names and computed key expressions read a variable.
// In particular, { __st: value } and row.__st do not reference the helper.
function isValueUse(id: ts.Identifier): boolean {
  const parent = id.parent;
  return (
    !ts.isPartOfTypeNode(id) &&
    (!("name" in parent) ||
      parent.name !== id ||
      ts.isShorthandPropertyAssignment(parent)) &&
    (!("propertyName" in parent) || parent.propertyName !== id) &&
    (!("label" in parent) || parent.label !== id)
  );
}

// An injected import could also capture a previously free reference in a
// sibling function. Check the module once, leaving sibling locals alone.
function importConflicts(source: ts.SourceFile) {
  const conflicts = new Map<string, ts.Node>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      runtimeImports.includes(node.text) &&
      isValueUse(node) &&
      !binding(node.text, node)
    ) {
      conflicts.set(node.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return conflicts;
}

function checkCallback(target: FusionTarget, replacement: string) {
  const names = new Set(callbackParameters);
  for (const match of replacement.matchAll(
    /^const (__stStage\d+) = await __stExecFuse\(/gmu,
  )) {
    if (match[1]) {
      names.add(match[1]);
    }
  }
  if (replacement.includes("const __stRet = ")) {
    names.add("__stRet");
  }
  // An exported local becomes a shorthand property on the stage result.
  // Reusing the discriminator would make a normal result look like an exit.
  if (names.has("__stStage0")) {
    const early = binding("__stEarly", target.body);
    if (early && early.pos >= target.body.pos && early.end <= target.body.end) {
      reject(early, "__stEarly");
    }
  }

  const local = (node: ts.Node | undefined) =>
    node && node.pos >= target.fnNode.pos && node.end <= target.fnNode.end;
  for (const name of names) {
    const declaration = binding(name, target.body);
    if (declaration && local(declaration)) {
      reject(declaration, name);
    }
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      names.has(node.text) &&
      isValueUse(node) &&
      !local(binding(node.text, node))
    ) {
      reject(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(target.body);
}

export function generatedNameCheck(source: ts.SourceFile) {
  let conflicts: Map<string, ts.Node> | undefined;
  const possible = /__st|_args|_this|\\u/u.test(source.text);
  return (
    target: FusionTarget,
    compiled: {
      readonly standalone?: boolean;
      readonly estimatedRoundTrips: number;
      readonly patch: { readonly replacement: string };
    },
  ) => {
    if (!possible) {
      return;
    }
    conflicts ??= importConflicts(source);
    for (const name of runtimeImports) {
      if (name === "__stAssertStandalone" && !compiled.standalone) {
        continue;
      }
      const conflict = binding(name, target.body) ?? conflicts.get(name);
      if (conflict) {
        reject(conflict, name);
      }
    }
    if (compiled.estimatedRoundTrips > 0) {
      checkCallback(target, compiled.patch.replacement);
    }
  };
}
