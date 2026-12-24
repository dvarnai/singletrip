import ts from "typescript";
import { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import {
  classifyStatementAwaitKind,
  partitionFusedStatements,
} from "./cfg-stage-partitioner.ts";
import { emitMultiStageBody } from "./multi-stage-emitter.ts";
import { validateReplayMutations } from "./replay-mutations.ts";
import { assertReplaySafe } from "./replay-safety.ts";
import { buildPatchedSourceMap } from "./source-map-v3.ts";
import { applyTextPatches, lowerStageStatements } from "./stage-code-emitter.ts";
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

function buildSingleStageBodyPatch(options: {
  readonly body: ts.Block;
  readonly single: {
    readonly statements: readonly ts.Statement[];
    readonly hasWrites: boolean;
  };
  readonly targetName: string;
  readonly sourceLocation: string;
  readonly thisExpr: string;
  readonly paramsArrayExpr: string;
  readonly bodyOpenOrigLine: number;
  readonly bodyCloseOrigLine: number;
  readonly sourceFile: ts.SourceFile;
  readonly fullCode: string;
  readonly isTsFile: boolean;
}): { readonly patch: TextEditPatch; readonly needsRuntimeImport: boolean } {
  const lowered = lowerStageStatements({
    statements: options.single.statements,
    sourceFile: options.sourceFile,
    fullCode: options.fullCode,
    isTsFile: options.isTsFile,
    wrapEarlyReturnForMultiStage: false,
  });
  const headerLines = [
    "{",
    `  return __stExecFuse(${options.thisExpr}, ${options.paramsArrayExpr}, {`,
    '    marker: "__singletrip_compiled__",',
    `    targetName: ${JSON.stringify(options.targetName)},`,
    `    sourceLocation: ${JSON.stringify(options.sourceLocation)},`,
    `    hasWrites: ${String(options.single.hasWrites)},`,
    ...(lowered.hasReplayOnlyGuard ? ["    hasReplayOnlyGuard: true,"] : []),
    "    execute: async (_this, _args, __st) => {",
  ];
  const footerLines = ["    },", "  });", "}"];
  const bodyLines = lowered.code.split("\n");
  const replacement = [...headerLines, ...bodyLines, ...footerLines].join("\n");
  const lineMappings: (number | null)[] = [
    ...headerLines.map(() => options.bodyOpenOrigLine),
    ...bodyLines.map((_, idx) => lowered.lineMappings[idx] ?? options.bodyOpenOrigLine),
    ...footerLines.map(() => options.bodyCloseOrigLine),
  ];
  return {
    patch: {
      start: options.body.getStart(options.sourceFile),
      end: options.body.getEnd(),
      replacement,
      lineMappings,
    },
    needsRuntimeImport: true,
  };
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
}): {
  readonly patch: TextEditPatch;
  readonly needsRuntimeImport: boolean;
  readonly standalone?: boolean;
} {
  const rawStatements = options.skipFirstDirectiveStmt
    ? options.body.statements.slice(1)
    : [...options.body.statements];
  assertReplaySafe(rawStatements, options.sourceFile);
  const hasAnyAwait = rawStatements.some(
    (stmt) => classifyStatementAwaitKind(stmt, options.sourceFile) !== "none",
  );
  if (rawStatements.length === 0 || !hasAnyAwait) {
    validateReplayMutations(rawStatements, options.sourceFile, options.fileName);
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
  for (const partition of partitions) {
    if (partition.kind === "fused-stage") {
      validateReplayMutations(partition.statements, options.sourceFile, options.fileName);
    }
  }

  const line =
    options.sourceFile.getLineAndCharacterOfPosition(
      options.fnNode.getStart(options.sourceFile),
    ).line + 1;
  const bodyOpenOrigLine = options.sourceFile.getLineAndCharacterOfPosition(
    options.body.getStart(options.sourceFile),
  ).line;
  const bodyCloseOrigLine = options.sourceFile.getLineAndCharacterOfPosition(
    options.body.getEnd(),
  ).line;
  const sourceLocation = `${options.fileName}:${String(line)}`;
  const thisExpr = ts.isArrowFunction(options.fnNode) ? "undefined" : "this";
  const paramsArrayExpr = extractParamExpressions(options.fnNode.parameters);

  if (partitions.length === 1 && partitions[0]?.kind === "fused-stage") {
    return buildSingleStageBodyPatch({
      body: options.body,
      single: partitions[0],
      targetName: options.targetName,
      sourceLocation,
      thisExpr,
      paramsArrayExpr,
      bodyOpenOrigLine,
      bodyCloseOrigLine,
      sourceFile: options.sourceFile,
      fullCode: options.fullCode,
      isTsFile: options.isTsFile,
    });
  }

  const multiStage = emitMultiStageBody({
    partitions,
    targetName: options.targetName,
    sourceLocation,
    thisExpr,
    paramsArrayExpr,
    bodyOpenOrigLine,
    bodyCloseOrigLine,
    sourceFile: options.sourceFile,
    fullCode: options.fullCode,
    isTsFile: options.isTsFile,
  });

  return {
    patch: {
      start: options.body.getStart(options.sourceFile),
      end: options.body.getEnd(),
      replacement: multiStage.code,
      lineMappings: multiStage.lineMappings,
    },
    standalone: true,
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
  readonly standalone: boolean;
} {
  const patches: TextEditPatch[] = [];
  let needsRuntimeImport = false;
  let standalone = false;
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
    if (!hasAsyncModifier(fnNode) || !fnNode.body) {
      return;
    }
    if (!ts.isBlock(fnNode.body)) {
      if (inheritedMaxStages !== null) {
        const line =
          options.sourceFile.getLineAndCharacterOfPosition(
            fnNode.getStart(options.sourceFile),
          ).line + 1;
        throw new UnfusableBarrierError(
          options.fileName + ":" + String(line),
          "Use a block body for an async arrow in a fused module so calls can be checked before replay.",
        );
      }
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
    patches.push(compiled.patch);
    needsRuntimeImport ||= compiled.needsRuntimeImport;
    standalone ||= compiled.standalone === true;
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
  return { patches, needsRuntimeImport, standalone };
}

export function transformSingleTripFused(
  code: string,
  options?: TransformFusedOptions,
): TransformFusedResult {
  if (!code.includes("fused") && !code.includes("use singletrip")) {
    return { code, map: null, transformed: false, diagnostics: [] };
  }

  const fileName = options?.fileName ?? "anonymous.ts";
  const emitMap = options?.sourcemap ?? true;
  const isTsFile = /\.[cm]?tsx?$/iu.test(fileName);
  const runtimeImport = options?.runtimeImportSpecifier ?? "singletrip";
  const sourceFile = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx(?:$|\?)/iu.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const fileDirectiveMaxStages = parseDirectiveMaxStages(sourceFile.statements[0]);
  const { patches, needsRuntimeImport, standalone } = collectFusedTargetPatches({
    sourceFile,
    fullCode: code,
    fileName,
    isTsFile,
    fileDirectiveMaxStages,
  });

  if (patches.length === 0) {
    return { code, map: null, transformed: false, diagnostics: [] };
  }

  const extraImport = standalone
    ? ", assertStandaloneFusePlan as __stAssertStandalone"
    : "";
  const importHeader = `import { executeCompiledFusePlan as __stExecFuse, fuseGuard as __stGuard${extraImport} } from ${JSON.stringify(runtimeImport)};\n`;
  const firstStmt = sourceFile.statements[0];
  const insertOffset =
    fileDirectiveMaxStages !== null && firstStmt ? firstStmt.getEnd() + 1 : 0;

  const allPatches: readonly TextEditPatch[] = needsRuntimeImport
    ? [
        ...patches,
        {
          start: Math.min(insertOffset, code.length),
          end: Math.min(insertOffset, code.length),
          replacement: importHeader,
          lineMappings: [null, null],
        },
      ]
    : patches;

  const bodyPatched = applyTextPatches(code, allPatches);
  const map = emitMap
    ? buildPatchedSourceMap({
        originalCode: code,
        patches: allPatches,
        fileName,
      })
    : null;

  return {
    code: bodyPatched,
    map,
    transformed: true,
    diagnostics: [],
  };
}
