import ts from "typescript";
import { lowerStageStatements, pushMappedStmtLines } from "./stage-code-emitter.ts";
import type { SourceMappedChunk } from "./types/source-mapped-chunk.ts";
import type { StagePartition } from "./types/stage-partition.ts";

function collectStageBindings(statements: readonly ts.Statement[]) {
  const groups = {
    const: new Set<string>(),
    let: new Set<string>(),
    var: new Set<string>(),
  };
  const collectBinding = (binding: ts.BindingName, names: Set<string>): void => {
    if (ts.isIdentifier(binding)) {
      names.add(binding.text);
      return;
    }
    for (const elem of binding.elements) {
      if (ts.isBindingElement(elem)) {
        collectBinding(elem.name, names);
      }
    }
  };
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      const { flags, declarations } = stmt.declarationList;
      const names =
        flags & ts.NodeFlags.Let
          ? groups.let
          : flags & ts.NodeFlags.BlockScoped
            ? groups.const
            : groups.var;
      for (const decl of declarations) {
        collectBinding(decl.name, names);
      }
    }
  }
  return Object.entries(groups)
    .filter(([, names]) => names.size > 0)
    .map(([keyword, names]) => ({ keyword, fields: [...names].join(", ") }));
}

function emitStageHeaderLines(options: {
  readonly isLastPartition: boolean;
  readonly stageIndex: number;
  readonly thisExpr: string;
  readonly paramsArrayExpr: string;
  readonly targetName: string;
  readonly sourceLocation: string;
  readonly hasWrites: boolean;
  readonly hasReplayOnlyGuard: boolean;
}): readonly string[] {
  const prefix = options.isLastPartition
    ? `return await __stExecFuse(${options.thisExpr}, ${options.paramsArrayExpr}, {`
    : `const __stStage${String(options.stageIndex)} = await __stExecFuse(${options.thisExpr}, ${options.paramsArrayExpr}, {`;
  return [
    prefix,
    '  marker: "__singletrip_compiled__",',
    `  targetName: ${JSON.stringify(`${options.targetName}#stage${String(options.stageIndex + 1)}`)},`,
    `  sourceLocation: ${JSON.stringify(options.sourceLocation)},`,
    ...(options.stageIndex > 0
      ? [
          `  stageAllowance: { additionalTrips: 1, reason: ${JSON.stringify(`fused:stage-${String(options.stageIndex + 1)}`)} },`,
        ]
      : []),
    `  hasWrites: ${String(options.hasWrites)},`,
    ...(options.hasReplayOnlyGuard ? ["  hasReplayOnlyGuard: true,"] : []),
    "  execute: async (_this, _args, __st) => {",
  ];
}

export function emitMultiStageBody(options: {
  readonly partitions: readonly StagePartition[];
  readonly targetName: string;
  readonly sourceLocation: string;
  readonly thisExpr: string;
  readonly paramsArrayExpr: string;
  readonly bodyOpenOrigLine: number;
  readonly bodyCloseOrigLine: number;
  readonly sourceFile: ts.SourceFile;
  readonly fullCode: string;
  readonly isTsFile: boolean;
}): SourceMappedChunk {
  const codeLines: string[] = ["{"];
  const lineMappings: (number | null)[] = [options.bodyOpenOrigLine];
  const dummyReturn = options.isTsFile ? "undefined as never" : "undefined";
  const earlyFalseLiteral = options.isTsFile ? "false as const" : "false";
  const cumulativeDbVars = new Set<string>();

  const pushSynthetic = (text: string, mappedLine: number): void => {
    for (const line of text.split("\n")) {
      codeLines.push(line);
      lineMappings.push(mappedLine);
    }
  };

  // Check at entry, even for leading barriers and methods with no query stage.
  pushSynthetic(
    `__stAssertStandalone(${options.thisExpr}, ${options.paramsArrayExpr}, { marker: "__singletrip_compiled__", sourceLocation: ${JSON.stringify(options.sourceLocation)} });`,
    options.bodyOpenOrigLine,
  );

  for (const [partIdx, part] of options.partitions.entries()) {
    if (part.kind === "barrier-segment") {
      for (const stmt of part.statements) {
        const sLine = options.sourceFile.getLineAndCharacterOfPosition(
          stmt.getStart(options.sourceFile),
        ).line;
        const eLine = options.sourceFile.getLineAndCharacterOfPosition(
          stmt.getEnd(),
        ).line;
        const raw = options.fullCode.slice(
          stmt.getStart(options.sourceFile),
          stmt.getEnd(),
        );
        pushMappedStmtLines(codeLines, lineMappings, raw, sLine, eLine);
      }
      continue;
    }

    const isLastPartition = partIdx === options.partitions.length - 1;
    const firstStmt = part.statements[0];
    const lastStmt = part.statements.at(-1);
    const stageStartOrig = firstStmt
      ? options.sourceFile.getLineAndCharacterOfPosition(
          firstStmt.getStart(options.sourceFile),
        ).line
      : options.bodyOpenOrigLine;
    const stageEndOrig = lastStmt
      ? options.sourceFile.getLineAndCharacterOfPosition(lastStmt.getEnd()).line
      : options.bodyCloseOrigLine;

    const lowered = lowerStageStatements({
      statements: part.statements,
      sourceFile: options.sourceFile,
      fullCode: options.fullCode,
      isTsFile: options.isTsFile,
      wrapEarlyReturnForMultiStage: !isLastPartition,
      initialDbVars: cumulativeDbVars,
    });
    for (const dbVar of part.dbVariables) {
      cumulativeDbVars.add(dbVar);
    }

    for (const hdr of emitStageHeaderLines({
      isLastPartition,
      stageIndex: part.stageIndex,
      thisExpr: options.thisExpr,
      paramsArrayExpr: options.paramsArrayExpr,
      targetName: options.targetName,
      sourceLocation: options.sourceLocation,
      hasWrites: part.hasWrites,
      hasReplayOnlyGuard: lowered.hasReplayOnlyGuard,
    })) {
      pushSynthetic(hdr, stageStartOrig);
    }

    for (const [idx, bodyLine] of lowered.code.split("\n").entries()) {
      codeLines.push(bodyLine);
      lineMappings.push(lowered.lineMappings[idx] ?? stageStartOrig);
    }

    if (isLastPartition) {
      pushSynthetic("  },\n});", stageEndOrig);
    } else {
      const bindings = collectStageBindings(part.statements);
      const exportFields = bindings.map(({ fields }) => `, ${fields}`).join("");
      const stageVar = `__stStage${String(part.stageIndex)}`;
      pushSynthetic(`    if (__st.isCapturing) { return ${dummyReturn}; }`, stageEndOrig);
      pushSynthetic(
        `    return { __stEarly: ${earlyFalseLiteral}${exportFields} };\n  },\n});`,
        stageEndOrig,
      );
      pushSynthetic(
        `if (${stageVar}.__stEarly) { return ${stageVar}.__stVal; }`,
        stageEndOrig,
      );
      for (const { keyword, fields } of bindings) {
        pushSynthetic(`${keyword} { ${fields} } = ${stageVar};`, stageEndOrig);
      }
    }
  }

  codeLines.push("}");
  lineMappings.push(options.bodyCloseOrigLine);
  return { code: codeLines.join("\n"), lineMappings };
}
