import ts from "typescript";
import type { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import {
  classifyStatementAwaitKind,
  partitionFusedStatements,
} from "./cfg-stage-partitioner.ts";
import { emitMultiStageBody } from "./multi-stage-emitter.ts";
import { isFusionDirective, mayContainFusion } from "./fusion-opt-in.ts";
import { visitFusionTargets } from "./fusion-targets.ts";
import type { FusionReportEntry } from "./interfaces/fusion-report-entry.ts";
import type { FusionTarget } from "./types/fusion-target.ts";
import { validateReplayMutations } from "./replay-mutations.ts";
import { assertReplaySafe } from "./replay-safety.ts";
import { buildPatchedSourceMap } from "./source-map-v3.ts";
import { applyTextPatches, lowerStageStatements } from "./stage-code-emitter.ts";
import type { TextEditPatch } from "./types/text-edit-patch.ts";
import type { TransformFusedOptions } from "./types/transform-fused-options.ts";
import type { TransformFusedResult } from "./types/transform-fused-result.ts";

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

function compileTargetFunctionBody(
  options: FusionTarget & {
    readonly sourceFile: ts.SourceFile;
    readonly fullCode: string;
    readonly fileName: string;
    readonly isTsFile: boolean;
  },
): {
  readonly patch: TextEditPatch;
  readonly needsRuntimeImport: boolean;
  readonly standalone?: boolean;
  readonly estimatedRoundTrips: number;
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
      estimatedRoundTrips: 0,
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
  const thisExpr =
    ts.isArrowFunction(options.fnNode) && !ts.isPropertyDeclaration(options.fnNode.parent)
      ? "undefined"
      : "this";
  const paramsArrayExpr = extractParamExpressions(options.fnNode.parameters);

  if (partitions.length === 1 && partitions[0]?.kind === "fused-stage") {
    return {
      estimatedRoundTrips: 1,
      ...buildSingleStageBodyPatch({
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
      }),
    };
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
    estimatedRoundTrips: partitions.filter((part) => part.kind === "fused-stage").length,
    needsRuntimeImport: true,
  };
}

function planFusion(code: string, options?: TransformFusedOptions) {
  const fileName = options?.fileName ?? "anonymous.ts";
  const isTsFile = /\.[cm]?tsx?$/iu.test(fileName);
  const sourceFile = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx(?:$|\?)/iu.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  // TypeScript normalizes Windows separators when parsing. Use the same
  // spelling for diagnostics, report entries and source maps.
  sourceFile.fileName = fileName;
  const patches: TextEditPatch[] = [];
  const report: FusionReportEntry[] = [];
  const errors: UnfusableBarrierError[] = [];
  let needsRuntimeImport = false;
  let standalone = false;
  const location = (node: ts.Node) => ({
    file: fileName,
    line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
  });

  visitFusionTargets(sourceFile, {
    compile(target) {
      const compiled = compileTargetFunctionBody({
        ...target,
        sourceFile,
        fullCode: code,
        fileName,
        isTsFile,
      });
      patches.push(compiled.patch);
      needsRuntimeImport ||= compiled.needsRuntimeImport;
      standalone ||= compiled.standalone === true;
      const estimatedRoundTrips = compiled.estimatedRoundTrips;
      report.push({
        ...location(target.fnNode),
        targetName: target.targetName,
        status: "fused",
        estimatedRoundTrips,
        reason:
          estimatedRoundTrips === 0
            ? "No database stages required."
            : estimatedRoundTrips === 1
              ? "Queries fit in a single database stage."
              : "Separate database stages are required by the workflow.",
      });
    },
    skip(node, targetName, reason) {
      report.push({
        ...location(node),
        targetName,
        status: "skipped",
        estimatedRoundTrips: null,
        reason,
      });
    },
    reject(targetName, error) {
      errors.push(error);
      const separator = error.location.lastIndexOf(":");
      const line = Number(error.location.slice(separator + 1));
      const known = separator >= 0 && Number.isSafeInteger(line) && line > 0;
      report.push({
        file: known ? error.location.slice(0, separator) : fileName,
        line: known ? line : 1,
        targetName,
        status: "rejected",
        estimatedRoundTrips: null,
        reason: error.reason,
      });
    },
  });
  if (options?.onReport) {
    for (const entry of report) {
      options.onReport(entry);
    }
  }
  return {
    fileName,
    sourceFile,
    patches,
    report,
    needsRuntimeImport,
    standalone,
    errors,
  };
}

/** Inspect every candidate, including failures, without returning executable code. */
export function analyzeSingleTripFusion(
  code: string,
  options?: TransformFusedOptions,
): readonly FusionReportEntry[] {
  return planFusion(code, options).report;
}

export function transformSingleTripFused(
  code: string,
  options?: TransformFusedOptions,
): TransformFusedResult {
  if (!mayContainFusion(code) && !code.includes("async")) {
    return { code, map: null, transformed: false, diagnostics: [], report: [] };
  }
  const {
    fileName,
    sourceFile,
    patches,
    needsRuntimeImport,
    standalone,
    report,
    errors,
  } = planFusion(code, options);
  if (errors[0]) {
    throw errors[0];
  }
  if (patches.length === 0) {
    return { code, map: null, transformed: false, diagnostics: [], report };
  }

  const emitMap = options?.sourcemap ?? true;
  const runtimeImport = options?.runtimeImportSpecifier ?? "singletrip";
  const extraImport = standalone
    ? ", assertStandaloneFusePlan as __stAssertStandalone"
    : "";
  const importHeader = `import { executeCompiledFusePlan as __stExecFuse, fuseGuard as __stGuard${extraImport} } from ${JSON.stringify(runtimeImport)};\n`;
  const firstStmt = sourceFile.statements[0];
  const directive = firstStmt && isFusionDirective(firstStmt);
  const insertOffset = directive
    ? firstStmt.getEnd()
    : (ts.getShebang(code)?.length ?? 0);

  const allPatches: readonly TextEditPatch[] = needsRuntimeImport
    ? [
        ...patches,
        {
          start: Math.min(insertOffset, code.length),
          end: Math.min(insertOffset, code.length),
          replacement: insertOffset ? "\n" + importHeader : importHeader,
          lineMappings: insertOffset ? [null, null, null] : [null, null],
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
    report,
  };
}
