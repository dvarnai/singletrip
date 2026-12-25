import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { MutationPlanSpec } from "../../core/types/mutation-plan-spec.ts";
import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import { PG_MUTATION_GUARD, preparePgGuardedWrites } from "./pg-automatic-guards.ts";
import { assertPgBatchShape, PgBatchWrite } from "./pg-batch-write.ts";
import {
  buildGuardReusedQuery,
  buildSharedReadCteDef,
  planReadEnvelopeGuardReuse,
} from "./pg-guard-read-optimizer.ts";
import { assertIndependentPgWrites } from "./pg-independent-writes.ts";
import { offsetPgParameters, stripTrailingSemicolon } from "./pg-parameter-rewriter.ts";
import { pgTextProjection, pgTextTypes } from "./pg-text-rows.ts";

const JSON_ARRAY_CHUNK_SIZE = 50;

const SAFE_JSON_VALUE_EXPR =
  "CASE WHEN json_typeof(e.value) = 'number' AND length(e.value::text) > 15 " +
  "THEN to_json(e.value #>> '{}') ELSE e.value END";

function buildPositionalRowArrayExpr(
  rowAlias: string,
  castModes: readonly ("json" | "text")[],
): string {
  const expressions = castModes.map((mode, index) => {
    const colRef = `"${rowAlias}"."c${String(index)}"`;
    return mode === "text" ? `${colRef}::text` : colRef;
  });

  if (expressions.length <= JSON_ARRAY_CHUNK_SIZE) {
    return `json_build_array(${expressions.join(", ")})`;
  }

  const chunks: string[] = [];
  for (let start = 0; start < expressions.length; start += JSON_ARRAY_CHUNK_SIZE) {
    const slice = expressions.slice(start, start + JSON_ARRAY_CHUNK_SIZE);
    chunks.push(`to_jsonb(json_build_array(${slice.join(", ")}))`);
  }
  return `(${chunks.join(" || ")})::json`;
}

function buildColumnAliasList(count: number): string {
  const aliases: string[] = [];
  for (let index = 0; index < count; index += 1) {
    aliases.push(`"c${String(index)}"`);
  }
  return aliases.join(", ");
}

function buildReadSubqueryProjection(
  shiftedSql: string,
  index: number,
  resultMode: "array" | "object" | undefined,
  castModes?: readonly ("json" | "text")[],
): string {
  const alias = `_st_q${String(index)}`;
  if (castModes && castModes.length > 0) {
    const colList = buildColumnAliasList(castModes.length);
    const rowArray = buildPositionalRowArrayExpr(alias, castModes);
    return `COALESCE(to_json(ARRAY(SELECT ${rowArray} FROM (${shiftedSql}) AS "${alias}" (${colList}))), '[]'::json)`;
  }

  if (resultMode === "array") {
    return (
      `COALESCE(to_json(ARRAY(` +
      `SELECT COALESCE((SELECT json_agg(${SAFE_JSON_VALUE_EXPR}) FROM json_each(row_to_json("${alias}")) AS e), '[]'::json) ` +
      `FROM (${shiftedSql}) AS "${alias}"` +
      `)), '[]'::json)`
    );
  }

  return (
    `COALESCE(to_json(ARRAY(` +
    `SELECT COALESCE((SELECT json_object_agg(e.key, ${SAFE_JSON_VALUE_EXPR}) FROM json_each(row_to_json("${alias}")) AS e), '{}'::json) ` +
    `FROM (${shiftedSql}) AS "${alias}"` +
    `)), '[]'::json)`
  );
}

function buildCteRefReadProjection(
  cteName: string,
  index: number,
  resultMode: "array" | "object" | undefined,
): string {
  const alias = `_st_q${String(index)}`;
  const aggExpr =
    resultMode === "array"
      ? `SELECT COALESCE((SELECT json_agg(${SAFE_JSON_VALUE_EXPR}) FROM json_each(row_to_json("${alias}")) AS e), '[]'::json)`
      : `SELECT COALESCE((SELECT json_object_agg(e.key, ${SAFE_JSON_VALUE_EXPR}) FROM json_each(row_to_json("${alias}")) AS e), '{}'::json)`;
  return `COALESCE(to_json(ARRAY(${aggExpr} FROM "${cteName}" AS "${alias}")), '[]'::json)`;
}

function appendReadProjection(
  item: ReadBatchItem,
  index: number,
  params: unknown[],
  guarded = false,
) {
  const cleanSql = stripTrailingSemicolon(item.payload.sql);
  const shiftedSql = offsetPgParameters(cleanSql, params.length);
  params.push(...item.payload.params);
  const projection =
    item.driverOptions?.types === pgTextTypes
      ? pgTextProjection(shiftedSql, "records")
      : buildReadSubqueryProjection(
          shiftedSql,
          index,
          item.resultMode,
          item.columnCastModes,
        );
  const result = guarded
    ? `CASE WHEN ${PG_MUTATION_GUARD} THEN ${projection} END`
    : projection;
  return `${result} AS "r${String(index)}"`;
}

export function compilePgReadEnvelope(
  items: readonly ReadBatchItem[],
): CompiledQueryPayload {
  const guardReuse = planReadEnvelopeGuardReuse(items);
  const params: unknown[] = [];
  const sharedCtes: string[] = [];

  if (guardReuse) {
    for (const [readIdx, cteName] of guardReuse.sharedReadIndices.entries()) {
      const readItem = items[readIdx];
      if (readItem) {
        sharedCtes.push(buildSharedReadCteDef(cteName, readItem, params));
      }
    }
  }

  const projections = items.map((item, index) => {
    const sharedCteName = guardReuse?.sharedReadIndices.get(index);
    if (sharedCteName) {
      const typed = item.driverOptions?.types === pgTextTypes;
      const proj = typed
        ? pgTextProjection({ quotedCte: `"${sharedCteName}"` }, "records")
        : buildCteRefReadProjection(sharedCteName, index, item.resultMode);
      return `${proj} AS "r${String(index)}"`;
    }

    const guardRewrite = guardReuse?.guardRewrites.get(index);
    if (guardRewrite) {
      const reused = buildGuardReusedQuery(
        guardRewrite.cteName,
        guardRewrite.residualPredicates,
        params,
      );
      const proj = buildReadSubqueryProjection(
        reused.sql,
        index,
        item.resultMode,
        item.columnCastModes,
      );
      return `${proj} AS "r${String(index)}"`;
    }

    return appendReadProjection(item, index, params);
  });

  const withPrefix = sharedCtes.length > 0 ? `WITH ${sharedCtes.join(", ")} ` : "";
  return {
    sql: `${withPrefix}SELECT ${projections.join(", ")}`,
    params,
  };
}

function buildStepOutputProjection(
  cteName: string,
  index: number,
  step: MutationStepSpec,
): string {
  if (!step.hasReturning) {
    return `'[]'::json AS "s${String(index)}"`;
  }
  if (step.driverOptions?.types === pgTextTypes) {
    return `${pgTextProjection({ quotedCte: `"${cteName}"` })} AS "s${String(index)}"`;
  }
  const rowAlias = `_st_r${String(index)}`;
  if (step.columnCastModes.length > 0) {
    const colList = buildColumnAliasList(step.columnCastModes.length);
    const rowArray = buildPositionalRowArrayExpr(rowAlias, step.columnCastModes);
    return `COALESCE(to_json(ARRAY(SELECT ${rowArray} FROM "${cteName}" AS "${rowAlias}" (${colList}))), '[]'::json) AS "s${String(index)}"`;
  }

  if (step.resultMode === "array") {
    return (
      `COALESCE(to_json(ARRAY(` +
      `SELECT COALESCE((SELECT json_agg(${SAFE_JSON_VALUE_EXPR}) FROM json_each(row_to_json("${rowAlias}")) AS e), '[]'::json) ` +
      `FROM "${cteName}" AS "${rowAlias}"` +
      `)), '[]'::json) AS "s${String(index)}"`
    );
  }

  return (
    `COALESCE(to_json(ARRAY(` +
    `SELECT COALESCE((SELECT json_object_agg(e.key, ${SAFE_JSON_VALUE_EXPR}) FROM json_each(row_to_json("${rowAlias}")) AS e), '{}'::json) ` +
    `FROM "${cteName}" AS "${rowAlias}"` +
    `)), '[]'::json) AS "s${String(index)}"`
  );
}

function prepareAutomaticWrites(plan: MutationPlanSpec) {
  // The public compiler can receive plans from outside the coordinator.
  // Recheck every direct write before embedding a guard or a snapshot read.
  if (
    plan.guards.length &&
    (plan.snapshotReads?.length ||
      plan.steps.some(
        (step) =>
          step.driverOptions?.singletripBatch !== undefined ||
          step.driverOptions?.singletripTopLevel !== undefined,
      ))
  ) {
    return preparePgGuardedWrites(plan);
  }
  if (plan.snapshotReads?.length) {
    assertPgBatchShape(plan);
    assertIndependentPgWrites(plan.steps);
  }
  return undefined;
}

export function compilePgMutationPlan(plan: MutationPlanSpec): CompiledQueryPayload {
  const automatic = prepareAutomaticWrites(plan);
  const params: unknown[] = [];
  const ctes: string[] = [];
  const hasGuards = plan.guards.length > 0;

  if (hasGuards) {
    for (const [index, guard] of plan.guards.entries()) {
      const cleanGuard = stripTrailingSemicolon(guard.query.sql);
      const shiftedGuard = offsetPgParameters(cleanGuard, params.length);
      params.push(...guard.query.params);
      const cteName = `_st_g${String(index)}`;
      if (index === 0) {
        ctes.push(`"${cteName}" AS (SELECT EXISTS(${shiftedGuard}) AS "ok")`);
      } else {
        const prevCte = `_st_g${String(index - 1)}`;
        ctes.push(
          `"${cteName}" AS (SELECT CASE WHEN "${prevCte}"."ok" THEN EXISTS(${shiftedGuard}) ELSE false END AS "ok" FROM "${prevCte}")`,
        );
      }
    }
    const lastGuardCte = `_st_g${String(plan.guards.length - 1)}`;
    // A null summary distinguishes a missing column privilege from a
    // normal false context guard. Both gate every write and snapshot.
    const gate = automatic?.privileges
      ? `CASE WHEN "ok" THEN NULLIF(${automatic.privileges}, false) ELSE false END`
      : '"ok"';
    ctes.push(
      `"_st_guard_summary" AS (SELECT ${gate} AS "all_passed" FROM "${lastGuardCte}")`,
    );
  }

  const stepProjections: string[] = [];

  for (const [index, step] of plan.steps.entries()) {
    const cteName = `_st_s${String(index)}`;
    const sourcePayload = automatic
      ? automatic.writes[index]
      : hasGuards
        ? step.buildGuardedQuery(PG_MUTATION_GUARD)
        : step.unguardedQuery;
    if (!sourcePayload) {
      throw new Error("Missing guarded PostgreSQL write.");
    }
    const cleanStep = stripTrailingSemicolon(sourcePayload.sql);
    const shiftedStep = offsetPgParameters(cleanStep, params.length);
    params.push(...sourcePayload.params);
    // The outer SELECT's command tag cannot convey each DML statement's
    // affected-row count. Count a constant in SQL without shipping one row
    // per change or altering explicit mutation projections.
    if (
      !step.hasReturning &&
      step.driverOptions?.singletripBatch instanceof PgBatchWrite
    ) {
      ctes.push(`"${cteName}" AS (${shiftedStep}\nRETURNING 1)`);
      stepProjections.push(
        `(SELECT count(*)::text FROM "${cteName}") AS "s${String(index)}"`,
      );
    } else {
      ctes.push(`"${cteName}" AS (${shiftedStep})`);
      stepProjections.push(buildStepOutputProjection(cteName, index, step));
    }
  }

  // Sibling subqueries observe the same statement snapshot. They read base
  // tables directly, without depending on the DML CTEs' RETURNING values.
  if (plan.snapshotReads) {
    for (const [index, item] of plan.snapshotReads.entries()) {
      stepProjections.push(appendReadProjection(item, index, params, hasGuards));
    }
  }

  const okExpr = hasGuards ? PG_MUTATION_GUARD : "true";
  const guardsArrayExpr = hasGuards
    ? `json_build_array(${plan.guards.map((_, index) => `(SELECT "ok" FROM "_st_g${String(index)}")`).join(", ")})`
    : "'[]'::json";

  return {
    sql:
      `WITH ${ctes.join(", ")} ` +
      `SELECT ${okExpr} AS "ok", ${guardsArrayExpr} AS "guards", ${stepProjections.join(", ")}`,
    params,
  };
}
