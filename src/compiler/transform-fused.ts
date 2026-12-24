import ts from "typescript";
import type { UnfusableBarrierError } from "../core/errors/unfusable-barrier-error.ts";
import { isFusionDirective, mayContainFusion } from "./fusion-opt-in.ts";
import { visitFusionTargets } from "./fusion-targets.ts";
import { generatedNameCheck } from "./generated-names.ts";
import type { FusionReportEntry } from "./interfaces/fusion-report-entry.ts";
import { buildPatchedSourceMap } from "./source-map-v3.ts";
import { applyTextPatches } from "./stage-code-emitter.ts";
import type { TextEditPatch } from "./types/text-edit-patch.ts";
import type { TransformFusedOptions } from "./types/transform-fused-options.ts";
import type { TransformFusedResult } from "./types/transform-fused-result.ts";
import { compileTargetFunctionBody } from "./compile-fusion-target.ts";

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

  const checkNames = generatedNameCheck(sourceFile);
  visitFusionTargets(sourceFile, {
    compile(target) {
      const compiled = compileTargetFunctionBody({
        ...target,
        sourceFile,
        fullCode: code,
        fileName,
        isTsFile,
      });
      if (compiled.needsRuntimeImport) {
        checkNames(target, compiled);
      }
      patches.push(compiled.patch);
      needsRuntimeImport ||= compiled.needsRuntimeImport;
      standalone ||= compiled.standalone === true;
      report.push({
        ...location(target.fnNode),
        targetName: target.targetName,
        status: "fused",
        estimatedRoundTrips: compiled.estimatedRoundTrips,
        reason: compiled.reason,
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
