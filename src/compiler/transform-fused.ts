import ts from "typescript";
import {
  classifyStatementAwaitKind,
  partitionFusedStatements,
} from "./cfg-stage-partitioner.ts";
import {
  applyTextPatches,
  emitMultiStageBody,
  lowerStageStatements,
} from "./stage-code-emitter.ts";
import type { TextEditPatch } from "./types/text-edit-patch.ts";
import type { TransformFusedOptions } from "./types/transform-fused-options.ts";
import type { TransformFusedResult } from "./types/transform-fused-result.ts";

function parseDirectiveMaxStages(stmt: ts.Statement | undefined): number | null {
  if (!stmt || !ts.isExpressionStatement(stmt) || !ts.isStringLiteral(stmt.expression)) {
    return null;
  }
  const text = stmt.expression.text.trim();
  if (text === "use singletrip") {
    return 1;
  }
  const match = /^use singletrip:\s*maxStages\s*=\s*(\d+)$/u.exec(text);
  return match?.[1] ? Number(match[1]) : null;
}

function parseFusedDecoratorMaxStages(node: ts.HasDecorators): number | null {
  const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
  if (!decorators) {
    return null;
  }
  for (const dec of decorators) {
    if (ts.isIdentifier(dec.expression) && dec.expression.text === "fused") {
      return 1;
    }
    if (
      ts.isCallExpression(dec.expression) &&
      ts.isIdentifier(dec.expression.expression) &&
      dec.expression.expression.text === "fused"
    ) {
      const firstArg = dec.expression.arguments[0];
      if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
        for (const prop of firstArg.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isIdentifier(prop.name) &&
            prop.name.text === "maxStages" &&
            ts.isNumericLiteral(prop.initializer)
          ) {
            return Number(prop.initializer.text);
          }
        }
      }
      return 1;
    }
  }
  return null;
}

function hasAsyncModifier(node: ts.Node): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(modifiers?.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword));
}

function extractParamExpressions(params: readonly ts.ParameterDeclaration[]): string {
  const names: string[] = [];
  const collectBinding = (binding: ts.BindingName): void => {
    if (ts.isIdentifier(binding)) {
      names.push(binding.text);
      return;
    }
    for (const elem of binding.elements) {
      if (ts.isBindingElement(elem)) {
        collectBinding(elem.name);
      }
    }
  };
  for (const param of params) {
    collectBinding(param.name);
  }
  return `[${names.join(", ")}]`;
}

function compileTargetFunctionBody(options: {
  readonly fnNode:
    | ts.MethodDeclaration
    | ts.FunctionDeclaration
    | ts.FunctionExpression
    | ts.ArrowFunction;
  readonly body: ts.Block;
  readonly targetName: string;
  readonly maxStages: number;
  readonly skipFirstDirectiveStmt: boolean;
  readonly sourceFile: ts.SourceFile;
  readonly fullCode: string;
  readonly fileName: string;
  readonly isTsFile: boolean;
}): { readonly patch: TextEditPatch; readonly needsRuntimeImport: boolean } | null {
  const rawStatements = options.skipFirstDirectiveStmt
    ? options.body.statements.slice(1)
    : [...options.body.statements];
  const hasAnyAwait = rawStatements.some(
    (stmt) => classifyStatementAwaitKind(stmt, options.sourceFile) !== "none",
  );
  if (rawStatements.length === 0 || !hasAnyAwait) {
    const insertPos = options.body.getStart(options.sourceFile) + 1;
    return {
      patch: {
        start: insertPos,
        end: insertPos,
        replacement: ' void "__singletrip_compiled__";',
      },
      needsRuntimeImport: false,
    };
  }

  const partitions = partitionFusedStatements(
    rawStatements,
    options.sourceFile,
    options.fileName,
    options.maxStages,
  );
  const fusedStages = partitions.filter((part) => part.kind === "fused-stage");
  if (fusedStages.length === 0) {
    const insertPos = options.body.getStart(options.sourceFile) + 1;
    return {
      patch: {
        start: insertPos,
        end: insertPos,
        replacement: ' void "__singletrip_compiled__";',
      },
      needsRuntimeImport: false,
    };
  }

  const line =
    options.sourceFile.getLineAndCharacterOfPosition(
      options.fnNode.getStart(options.sourceFile),
    ).line + 1;
  const sourceLocation = `${options.fileName}:${String(line)}`;
  const thisExpr = ts.isArrowFunction(options.fnNode) ? "undefined" : "this";
  const paramsArrayExpr = extractParamExpressions(options.fnNode.parameters);

  if (partitions.length === 1 && partitions[0]?.kind === "fused-stage") {
    const single = partitions[0];
    const loweredBody = lowerStageStatements({
      statements: single.statements,
      hasWrites: single.hasWrites,
      sourceFile: options.sourceFile,
      fullCode: options.fullCode,
      isTsFile: options.isTsFile,
      wrapEarlyReturnForMultiStage: false,
    });
    const replacement =
      `{\n  return __stExecFuse(${thisExpr}, ${paramsArrayExpr}, {\n` +
      `    marker: "__singletrip_compiled__",\n` +
      `    targetName: ${JSON.stringify(options.targetName)},\n` +
      `    sourceLocation: ${JSON.stringify(sourceLocation)},\n` +
      `    hasWrites: ${String(single.hasWrites)},\n` +
      `    execute: async (_this, _args, __st) => {\n${loweredBody}\n    },\n  });\n}`;
    return {
      patch: {
        start: options.body.getStart(options.sourceFile),
        end: options.body.getEnd(),
        replacement,
      },
      needsRuntimeImport: true,
    };
  }

  const multiStageReplacement = emitMultiStageBody({
    partitions,
    targetName: options.targetName,
    sourceLocation,
    thisExpr,
    paramsArrayExpr,
    sourceFile: options.sourceFile,
    fullCode: options.fullCode,
    isTsFile: options.isTsFile,
  });

  return {
    patch: {
      start: options.body.getStart(options.sourceFile),
      end: options.body.getEnd(),
      replacement: multiStageReplacement,
    },
    needsRuntimeImport: true,
  };
}

function collectFusedTargetPatches(options: {
  readonly sourceFile: ts.SourceFile;
  readonly fullCode: string;
  readonly fileName: string;
  readonly isTsFile: boolean;
  readonly fileDirectiveMaxStages: number | null;
}): {
  readonly patches: readonly TextEditPatch[];
  readonly needsRuntimeImport: boolean;
} {
  const patches: TextEditPatch[] = [];
  let needsRuntimeImport = false;
  const processedBodies = new Set<ts.Block>();

  const tryCompileFunction = (
    fnNode:
      | ts.MethodDeclaration
      | ts.FunctionDeclaration
      | ts.FunctionExpression
      | ts.ArrowFunction,
    targetName: string,
    inheritedMaxStages: number | null,
  ): void => {
    if (!hasAsyncModifier(fnNode) || !fnNode.body || !ts.isBlock(fnNode.body)) {
      return;
    }
    if (processedBodies.has(fnNode.body)) {
      return;
    }
    const localDirectiveStages = parseDirectiveMaxStages(fnNode.body.statements[0]);
    const effectiveStages = localDirectiveStages ?? inheritedMaxStages;
    if (effectiveStages === null) {
      return;
    }
    processedBodies.add(fnNode.body);
    const compiled = compileTargetFunctionBody({
      fnNode,
      body: fnNode.body,
      targetName,
      maxStages: effectiveStages,
      skipFirstDirectiveStmt: localDirectiveStages !== null,
      sourceFile: options.sourceFile,
      fullCode: options.fullCode,
      fileName: options.fileName,
      isTsFile: options.isTsFile,
    });
    if (compiled) {
      patches.push(compiled.patch);
      if (compiled.needsRuntimeImport) {
        needsRuntimeImport = true;
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) {
      const classStages =
        parseFusedDecoratorMaxStages(node) ?? options.fileDirectiveMaxStages;
      const className = node.name?.text ?? "AnonymousClass";
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member)) {
          const methodStages = parseFusedDecoratorMaxStages(member) ?? classStages;
          const methodName = member.name.getText(options.sourceFile);
          tryCompileFunction(member, `${className}.${methodName}`, methodStages);
        }
      }
    } else if (ts.isFunctionDeclaration(node)) {
      tryCompileFunction(
        node,
        node.name?.text ?? "anonymousFunction",
        options.fileDirectiveMaxStages,
      );
    } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const parentName =
        ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
          ? node.parent.name.text
          : "handler";
      const isTopLevelFileFn =
        options.fileDirectiveMaxStages !== null &&
        ts.isVariableDeclaration(node.parent) &&
        ts.isVariableDeclarationList(node.parent.parent) &&
        ts.isVariableStatement(node.parent.parent.parent) &&
        node.parent.parent.parent.parent === options.sourceFile;
      tryCompileFunction(
        node,
        parentName,
        isTopLevelFileFn ? options.fileDirectiveMaxStages : null,
      );
    }
    ts.forEachChild(node, visit);
  };

  visit(options.sourceFile);
  return { patches, needsRuntimeImport };
}

export function transformSingleTripFused(
  code: string,
  options?: TransformFusedOptions,
): TransformFusedResult {
  if (!code.includes("fused") && !code.includes("use singletrip")) {
    return { code, transformed: false, diagnostics: [] };
  }

  const fileName = options?.fileName ?? "anonymous.ts";
  const isTsFile = /\.[cm]?tsx?$/iu.test(fileName);
  const runtimeImport = options?.runtimeImportSpecifier ?? "singletrip";
  const sourceFile = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  const fileDirectiveMaxStages = parseDirectiveMaxStages(sourceFile.statements[0]);
  const { patches, needsRuntimeImport } = collectFusedTargetPatches({
    sourceFile,
    fullCode: code,
    fileName,
    isTsFile,
    fileDirectiveMaxStages,
  });

  if (patches.length === 0) {
    return { code, transformed: false, diagnostics: [] };
  }

  const importHeader = `import { executeCompiledFusePlan as __stExecFuse, fuseGuard as __stGuard } from ${JSON.stringify(runtimeImport)};\n`;
  const firstStmt = sourceFile.statements[0];
  const insertOffset =
    fileDirectiveMaxStages !== null && firstStmt ? firstStmt.getEnd() + 1 : 0;

  const allPatches = needsRuntimeImport
    ? [
        ...patches,
        {
          start: Math.min(insertOffset, code.length),
          end: Math.min(insertOffset, code.length),
          replacement: importHeader,
        },
      ]
    : patches;

  const bodyPatched = applyTextPatches(code, allPatches);

  return {
    code: bodyPatched,
    transformed: true,
    diagnostics: [],
  };
}
