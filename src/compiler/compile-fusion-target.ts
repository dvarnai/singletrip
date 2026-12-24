import type ts from "typescript";
import {
  classifyStatementAwaitKind,
  partitionFusedStatements,
} from "./cfg-stage-partitioner.ts";
import { emitMultiStageBody } from "./multi-stage-emitter.ts";
import { describeFusionPlan } from "./fusion-plan-report.ts";
import {
  concreteInputIndices,
  flattenedParameters,
  requiresStandaloneParameters,
} from "./nested-inputs.ts";
import { readBranch } from "./read-branch.ts";
import { compileInputBatch } from "./input-batch.ts";
import { inputBranches } from "./input-branches.ts";
import type { FusionTarget } from "./types/fusion-target.ts";
import { validateReplayMutations } from "./replay-mutations.ts";
import { assertReplaySafe } from "./replay-safety.ts";
import { validateSymbolicInputs } from "./symbolic-inputs.ts";
import { lowerStageStatements } from "./stage-code-emitter.ts";
import type { TextEditPatch } from "./types/text-edit-patch.ts";

function extractParamExpressions(params: readonly ts.ParameterDeclaration[]): string {
  const names = flattenedParameters(params).map((id) => id.text);
  return `[${names.join(", ")}]`;
}

function buildSingleStageBodyPatch(options: {
  readonly terminalRead: string | undefined;
  readonly parameters: readonly ts.ParameterDeclaration[];
  readonly body: ts.ConciseBody;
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
}): {
  readonly patch: TextEditPatch;
  readonly needsRuntimeImport: boolean;
  readonly standalone: boolean;
} {
  const lowered = lowerStageStatements({
    statements: options.single.statements,
    sourceFile: options.sourceFile,
    fullCode: options.fullCode,
    isTsFile: options.isTsFile,
    wrapEarlyReturnForMultiStage: false,
    terminalRead: options.terminalRead,
  });
  const standalone =
    !!options.terminalRead || requiresStandaloneParameters(options.parameters);
  const concrete = standalone
    ? []
    : concreteInputIndices(options.parameters, options.single.statements);
  const headerLines = [
    "{",
    ...(standalone
      ? [
          `__stAssertStandalone(${options.thisExpr}, ${options.paramsArrayExpr}, {marker:"__singletrip_compiled__",sourceLocation:${JSON.stringify(options.sourceLocation)}});`,
        ]
      : []),
    `  return __stExecFuse(${options.thisExpr}, ${options.paramsArrayExpr}, {`,
    '    marker: "__singletrip_compiled__",',
    `    targetName: ${JSON.stringify(options.targetName)},`,
    `    sourceLocation: ${JSON.stringify(options.sourceLocation)},`,
    `    hasWrites: ${String(options.single.hasWrites)},`,
    ...(concrete.length
      ? [`    concreteInputIndices: ${JSON.stringify(concrete)},`]
      : []),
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
    standalone,
  };
}

function compileLinearTarget(
  options: FusionTarget & {
    readonly terminalRead?: string;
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
  readonly reason: string;
} {
  const rawStatements = options.statements;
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
      reason: "No database stages required.",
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
      validateSymbolicInputs(partition.statements, options.sourceFile);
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
  const thisExpr = options.useThis ? "this" : "undefined";
  const paramsArrayExpr = extractParamExpressions(options.fnNode.parameters);

  const report = describeFusionPlan(partitions, options.sourceFile);
  if (partitions.length === 1 && partitions[0]?.kind === "fused-stage") {
    return {
      ...report,
      ...buildSingleStageBodyPatch({
        terminalRead: options.terminalRead,
        parameters: options.fnNode.parameters,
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
    ...report,
    needsRuntimeImport: true,
  };
}

export function compileTargetFunctionBody(
  options: Parameters<typeof compileLinearTarget>[0],
) {
  const { sourceFile, body } = options;
  const line =
    sourceFile.getLineAndCharacterOfPosition(options.fnNode.getStart(sourceFile)).line +
    1;
  const context = {
    ...options,
    thisExpr: options.useThis ? "this" : "undefined",
    paramsArrayExpr: extractParamExpressions(options.fnNode.parameters),
    sourceLocation: options.fileName + ":" + String(line),
  };
  const branch = inputBranches(options, context);
  const chunk =
    branch?.emit((stmt) => {
      const { patch } = compileLinearTarget({ ...options, statements: [stmt] });
      return { code: patch.replacement, lineMappings: patch.lineMappings ?? [] };
    }) ?? compileInputBatch(options, context);
  if (!chunk) {
    const read = readBranch(options.statements, sourceFile);
    if (!read) {
      return compileLinearTarget(options);
    }
    const compiled = compileLinearTarget({
      ...options,
      statements: read.statements,
      terminalRead: read.code,
    });
    return {
      ...compiled,
      standalone: true,
      reason: "A SQL guard selects one of two terminal reads in a single database trip.",
    };
  }
  return {
    patch: {
      start: body.getStart(sourceFile),
      end: body.getEnd(),
      replacement: chunk.code,
      lineMappings: chunk.lineMappings,
    },
    needsRuntimeImport: true,
    estimatedRoundTrips: 1,
    standalone: true,
    reason: branch
      ? "An input selects one validated branch before capture. At most one database trip."
      : "A bounded input batch allows up to 100 reads in one trip. An empty batch can use zero trips.",
  };
}
