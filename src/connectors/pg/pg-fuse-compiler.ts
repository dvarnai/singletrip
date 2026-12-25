import { FuseScalar } from "../../core/fuse-scalar.ts";
import { validateCteParameter } from "../../core/nested-inputs.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { FuseGuardEntry } from "../../core/types/fuse-guard-entry.ts";
import type { FuseStepEntry } from "../../core/types/fuse-step-entry.ts";
import type { PlanReporter } from "../../core/types/plan-reporter.ts";
import type { UnifiedFusePlanSpec } from "../../core/types/unified-fuse-plan-spec.ts";
import { propagateCompositeKeyPredicates } from "./pg-composite-fk-pushdown.ts";
import { branchCte, PgFlowExpression } from "./pg-flow-expression.ts";
import {
  astOnlyReferencesStep,
  buildTokenColumnExpr,
  camelToSnakeCase,
  compileGuardAstExpr,
  extractPrimaryTableName,
  quotePgIdent,
} from "./pg-fuse-guard-compiler.ts";
import { stripTrailingSemicolon } from "./pg-parameter-rewriter.ts";
import { skipPgLiteralOrComment } from "./pg-sql-scanner.ts";
import { pgTextProjection, pgTextTypes } from "./pg-text-rows.ts";
import { injectPgWriteGuardPredicate } from "./pg-write-guard-injector.ts";

export { camelToSnakeCase };

const JSON_ARRAY_CHUNK_SIZE = 50;

const SAFE_JSON_VALUE_EXPR =
  "CASE WHEN json_typeof(e.value) = 'number' AND length(e.value::text) > 15 " +
  "THEN to_json(e.value #>> '{}') ELSE e.value END";

function substituteParamSlot(
  rawParam: unknown,
  stepMap: ReadonlyMap<string, FuseStepEntry>,
  columnNameResolver: ((prop: string) => string) | undefined,
  outParams: unknown[],
  referencedStepIds: Set<string>,
  locationHint: string,
): string {
  if (rawParam instanceof FuseScalar) {
    return new PgFlowExpression(
      stepMap,
      columnNameResolver,
      outParams,
      referencedStepIds,
    ).scalar(rawParam.expression);
  }
  const token = validateCteParameter(rawParam, locationHint);
  if (token) {
    referencedStepIds.add(token.stepId);
    const colExpr = buildTokenColumnExpr(token, stepMap, columnNameResolver, outParams);
    const source = `SELECT ${colExpr} FROM ${quotePgIdent(token.stepId)}`;
    return token.__singletripCteToken === "set" ? source : `(${source} LIMIT 1)`;
  }
  outParams.push(rawParam);
  return `$${String(outParams.length)}`;
}

function rewriteStepSqlAndParams(
  sqlText: string,
  stepParams: readonly unknown[],
  stepMap: ReadonlyMap<string, FuseStepEntry>,
  columnNameResolver: ((prop: string) => string) | undefined,
  outParams: unknown[],
  referencedStepIds: Set<string>,
): string {
  const clean = stripTrailingSemicolon(sqlText);
  const chunks: string[] = [];
  let index = 0;

  while (index < clean.length) {
    if (clean[index] === "$") {
      const paramMatch = /^\$(\d+)\b/u.exec(clean.slice(index));
      if (paramMatch?.[1]) {
        const slot = Number(paramMatch[1]) - 1;
        chunks.push(
          substituteParamSlot(
            stepParams[slot],
            stepMap,
            columnNameResolver,
            outParams,
            referencedStepIds,
            "compilePgFusePlan",
          ),
        );
        index += paramMatch[0].length;
        continue;
      }
    }
    const jumped = skipPgLiteralOrComment(clean, index);
    if (jumped > index) {
      chunks.push(clean.slice(index, jumped));
      index = jumped;
      continue;
    }
    chunks.push(clean[index] ?? "");
    index += 1;
  }

  return chunks.join("");
}

function buildCteProjection(cteName: string, index: number, step: FuseStepEntry): string {
  if (!step.hasReturning) {
    return `'[]'::json`;
  }
  if (step.driverOptions?.types === pgTextTypes) {
    return pgTextProjection(
      { quotedCte: quotePgIdent(cteName) },
      step.gateOnGuardId ? "json" : "records",
    );
  }
  const rowAlias = `_st_row${String(index)}`;
  if (step.columnCastModes && step.columnCastModes.length > 0) {
    const aliases = step.columnCastModes
      .map((_, colIdx) => `"c${String(colIdx)}"`)
      .join(", ");
    const exprs = step.columnCastModes.map((mode, colIdx) => {
      const ref = `"${rowAlias}"."c${String(colIdx)}"`;
      return mode === "text" ? `${ref}::text` : ref;
    });
    const rowJson =
      exprs.length <= JSON_ARRAY_CHUNK_SIZE
        ? `json_build_array(${exprs.join(", ")})`
        : `(${Array.from({ length: Math.ceil(exprs.length / JSON_ARRAY_CHUNK_SIZE) }, (_, chunkIdx) => `to_jsonb(json_build_array(${exprs.slice(chunkIdx * JSON_ARRAY_CHUNK_SIZE, (chunkIdx + 1) * JSON_ARRAY_CHUNK_SIZE).join(", ")}))`).join(" || ")})::json`;
    return `COALESCE(to_json(ARRAY(SELECT ${rowJson} FROM ${quotePgIdent(cteName)} AS "${rowAlias}" (${aliases}))), '[]'::json)`;
  }

  const aggBody =
    step.resultMode === "array"
      ? `SELECT COALESCE((SELECT json_agg(${SAFE_JSON_VALUE_EXPR}) FROM json_each(row_to_json("${rowAlias}")) AS e), '[]'::json)`
      : `SELECT COALESCE((SELECT json_object_agg(e.key, ${SAFE_JSON_VALUE_EXPR}) FROM json_each(row_to_json("${rowAlias}")) AS e), '{}'::json)`;

  return `COALESCE(to_json(ARRAY(${aggBody} FROM ${quotePgIdent(cteName)} AS "${rowAlias}")), '[]'::json)`;
}

function compileWriteStepCte(
  step: FuseStepEntry,
  plan: UnifiedFusePlanSpec,
  stepMap: ReadonlyMap<string, FuseStepEntry>,
  hasGuards: boolean,
  outParams: unknown[],
): string {
  const refs = new Set<string>();
  const rewrittenWrite = rewriteStepSqlAndParams(
    step.payload.sql,
    step.payload.params,
    stepMap,
    plan.columnNameResolver,
    outParams,
    refs,
  );

  const writeTable = extractPrimaryTableName(rewrittenWrite);
  const toctouPredicates: string[] = [];
  if (writeTable && /^\s*(?:update|delete)\b/iu.test(rewrittenWrite)) {
    for (const refStepId of refs) {
      const refStep = stepMap.get(refStepId);
      if (refStep && extractPrimaryTableName(refStep.payload.sql) === writeTable) {
        for (const guard of plan.guards) {
          if (guard.ast && astOnlyReferencesStep(guard.ast, refStepId)) {
            const pushed = compileGuardAstExpr(
              guard.ast,
              stepMap,
              plan.columnNameResolver,
              outParams,
              { stepId: refStepId, tableName: writeTable },
            );
            if (pushed !== "true") {
              toctouPredicates.push(`(${pushed})`);
            }
          }
        }
      }
    }
  }

  const gateParts = [
    ...(hasGuards ? ['(SELECT "all_passed" FROM "_st_guard_summary")'] : []),
    ...toctouPredicates,
  ];
  const gateExpr = gateParts.join(" AND ");
  const finalWriteSql =
    gateExpr.length > 0
      ? injectPgWriteGuardPredicate(rewrittenWrite, gateExpr)
      : rewrittenWrite;
  return `${quotePgIdent(step.id)} AS (${finalWriteSql})`;
}

function projectStep(
  step: FuseStepEntry,
  index: number,
  plan: UnifiedFusePlanSpec,
): string {
  const base = buildCteProjection(step.id, index, step);
  let result =
    step.kind === "read" && step.gateOnGuardId
      ? `CASE WHEN (SELECT "ok" FROM ${quotePgIdent(step.gateOnGuardId)}) THEN ${base} ELSE '[]'::json END`
      : base;
  const branch = plan.readBranch;
  if (branch && (step.id === branch.whenTrue || step.id === branch.whenFalse)) {
    // The branch CTEs have no other consumers. CASE keeps the unselected
    // producer unevaluated. SQL NULL also distinguishes it from zero rows.
    const negate = step.id === branch.whenTrue ? "" : "NOT ";
    result = `CASE WHEN ${negate}(SELECT "take_first" FROM "_st_read_branch") THEN ${result} END`;
  }
  return `${result} AS "s${String(index)}"`;
}

export function compilePgFusePlan(plan: UnifiedFusePlanSpec): CompiledQueryPayload {
  return buildPgFusePlan(plan);
}

function reportPushdown(
  plan: UnifiedFusePlanSpec,
  steps: readonly FuseStepEntry[],
  report: PlanReporter,
): void {
  // The optimizer retains each original payload unless it actually added
  // a predicate. Use step positions, independently of interleaved guards.
  const emitted = new Set(
    plan.sequence.filter((item) => item.type === "step").map((item) => item.id),
  );
  const targets: number[] = [];
  for (const [index, step] of steps.entries()) {
    if (step.payload !== plan.steps[index]?.payload && emitted.has(step.id)) {
      targets.push(index);
    }
  }
  if (targets.length) {
    report("predicate-pushdown", targets);
  }
}

export function buildPgFusePlan(
  plan: UnifiedFusePlanSpec,
  reportPlan?: PlanReporter,
): CompiledQueryPayload {
  const outParams: unknown[] = [];
  const optimizedSteps = propagateCompositeKeyPredicates(
    plan.steps,
    plan.schemaMetadata,
    plan.columnNameResolver,
    plan.optimizer?.propagateCompositeKeyPredicates ?? true,
  );
  const stepMap = new Map<string, FuseStepEntry>(
    optimizedSteps.map((step) => [step.id, step]),
  );
  const guardMap = new Map<string, FuseGuardEntry>(
    plan.guards.map((guard) => [guard.id, guard]),
  );

  const ctes: string[] = [];
  const orderedGuardIds: string[] = [];
  const hasGuards = plan.guards.length > 0;
  let summaryInserted = false;

  const ensureGuardSummary = (): void => {
    const lastGuardId = plan.guards.at(-1)?.id;
    if (hasGuards && !summaryInserted && lastGuardId) {
      ctes.push(
        `"_st_guard_summary" AS (SELECT (SELECT "ok" FROM ${quotePgIdent(lastGuardId)}) AS "all_passed")`,
      );
      summaryInserted = true;
    }
  };

  for (const seqItem of plan.sequence) {
    if (seqItem.type === "guard") {
      const guard = guardMap.get(seqItem.id);
      if (!guard) {
        continue;
      }
      const guardBoolExpr = guard.rawQuery
        ? `EXISTS(${rewriteStepSqlAndParams(guard.rawQuery.sql, guard.rawQuery.params, stepMap, plan.columnNameResolver, outParams, new Set())})`
        : guard.ast
          ? compileGuardAstExpr(guard.ast, stepMap, plan.columnNameResolver, outParams)
          : "true";

      const prevGuardId = orderedGuardIds.at(-1);
      ctes.push(
        prevGuardId
          ? `${quotePgIdent(guard.id)} AS (SELECT CASE WHEN ${quotePgIdent(prevGuardId)}."ok" THEN (${guardBoolExpr}) ELSE false END AS "ok" FROM ${quotePgIdent(prevGuardId)})`
          : `${quotePgIdent(guard.id)} AS (SELECT (${guardBoolExpr}) AS "ok")`,
      );
      orderedGuardIds.push(guard.id);
      continue;
    }

    const step = stepMap.get(seqItem.id);
    if (!step) {
      continue;
    }

    if (step.kind === "read") {
      const rewritten = rewriteStepSqlAndParams(
        step.payload.sql,
        step.payload.params,
        stepMap,
        plan.columnNameResolver,
        outParams,
        new Set(),
      );
      ctes.push(`${quotePgIdent(step.id)} AS (${rewritten})`);
      continue;
    }

    if (orderedGuardIds.length === plan.guards.length) {
      ensureGuardSummary();
    }
    ctes.push(compileWriteStepCte(step, plan, stepMap, hasGuards, outParams));
  }

  ensureGuardSummary();
  if (plan.readBranch) {
    ctes.push(branchCte(plan, stepMap, outParams));
  }

  const okExpr = hasGuards ? '(SELECT "all_passed" FROM "_st_guard_summary")' : "true";
  const guardsArrayExpr = hasGuards
    ? `json_build_array(${plan.guards.map((guard) => `(SELECT "ok" FROM ${quotePgIdent(guard.id)})`).join(", ")})`
    : "'[]'::json";

  const stepSelects = optimizedSteps.map((step, index) => projectStep(step, index, plan));

  const commentPrefix = plan.sourceLocation
    ? `/* singletrip:fuse ${plan.sourceLocation.replaceAll("*/", "")} */ `
    : "";
  const selectTail = [
    `${okExpr} AS "ok"`,
    `${guardsArrayExpr} AS "guards"`,
    ...stepSelects,
  ].join(", ");

  if (reportPlan && optimizedSteps !== plan.steps) {
    reportPushdown(plan, optimizedSteps, reportPlan);
  }
  return {
    sql: `${commentPrefix}WITH ${ctes.join(", ")} SELECT ${selectTail}`,
    params: outParams,
  };
}
