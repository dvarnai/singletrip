import { GuardRejectedError } from "../../core/errors/guard-rejected-error.ts";
import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { DatabaseConnector } from "../../core/interfaces/database-connector.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { ConnectorCapabilities } from "../../core/types/connector-capabilities.ts";
import type { ConnectorMutationResponse } from "../../core/types/connector-mutation-response.ts";
import type { ConnectorUnifiedPlanResponse } from "../../core/types/connector-unified-plan-response.ts";
import type { MutationGuardSpec } from "../../core/types/mutation-guard-spec.ts";
import type { MutationPlanSpec } from "../../core/types/mutation-plan-spec.ts";
import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import type { PlanReporter } from "../../core/types/plan-reporter.ts";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import type { UnifiedFusePlanSpec } from "../../core/types/unified-fuse-plan-spec.ts";
import type { PgDriverClient } from "./interfaces/pg-driver-client.ts";
import { canonicalizePgReadPayload } from "./pg-ast-canonicalizer.ts";
import { assertPgBatchShape, PgBatchWrite } from "./pg-batch-write.ts";
import {
  buildPgReadEnvelope,
  compilePgGuardedReadEnvelope,
  compilePgMutationPlan,
} from "./pg-envelope-compiler.ts";
import {
  arrayModeTextTypeParser,
  decodeReadEnvelope,
  guardedReadItem,
  parseJsonRowsPayload,
} from "./pg-envelope-rows.ts";
import { buildPgFusePlan } from "./pg-fuse-compiler.ts";
import { firstFailedGuard } from "./pg-guard-ctes.ts";
import { assertPgGuardedReads } from "./pg-guarded-reads.ts";
import { assertIndependentPgWrites } from "./pg-independent-writes.ts";
import { planPgLookups } from "./pg-pk-coalesce-optimizer.ts";
import { fingerprintPgReadSql } from "./pg-read-fingerprint.ts";
import { PgReadPlanReporter } from "./pg-read-plan-reporter.ts";
import { parsePgReadRecords, pgTextTypes } from "./pg-text-rows.ts";
import { PgTopLevelWrite } from "./pg-top-level-write.ts";

function directWriteStep(plan: MutationPlanSpec) {
  // Even a single write needs the envelope to enforce its guards or to
  // include reads from the same statement snapshot.
  if (plan.guards.length || plan.snapshotReads?.length) {
    return undefined;
  }
  const queued = plan.steps.some(
    (step) => step.driverOptions?.singletripBatch !== undefined,
  );
  if (queued) {
    assertPgBatchShape(plan);
    if (plan.steps.length > 1) {
      return undefined;
    }
  }
  const step = queued
    ? plan.steps[0]
    : plan.steps.find((entry) => entry.driverOptions?.singletripTopLevel !== undefined);
  if (!step) {
    return undefined;
  }
  const write =
    step.driverOptions?.singletripTopLevel ?? step.driverOptions?.singletripBatch;
  if (
    plan.steps.length !== 1 ||
    !(write instanceof PgTopLevelWrite) ||
    step.driverOptions?.types !== pgTextTypes
  ) {
    throw new UnsupportedCapabilityError(
      "postgresql",
      "guarded or combined top-level writes",
    );
  }
  return { write, step };
}

function parseSnapshotRows(plan: MutationPlanSpec, row: readonly unknown[]) {
  // Write output slots follow the status and guard cells, then the reads in
  // submission order. Their caller-specific type parsers run in the queue.
  const start = 2 + plan.steps.length;
  return plan.snapshotReads?.map((read, index) => {
    const cell = row[start + index];
    if (typeof cell !== "string") {
      throw new Error("Missing PostgreSQL snapshot read result.");
    }
    return parsePgReadRecords(cell, read.resultMode ?? "object");
  });
}

export class PostgresConnector implements DatabaseConnector {
  public readonly dialectName = "postgresql";
  public readonly fingerprintReadSql = fingerprintPgReadSql;
  public readonly capabilities: ConnectorCapabilities = {
    supportsReadFusion: true,
    supportsAtomicMutationPlan: true,
    supportsReturning: true,
    supportsUnifiedFusePlan: true,
    supportsFlowExpressions: true,
  };

  private readonly client: PgDriverClient;

  public constructor(client: PgDriverClient) {
    this.client = client;
  }

  public canonicalizeRead(payload: {
    readonly sql: string;
    readonly params: readonly unknown[];
  }) {
    return canonicalizePgReadPayload(payload);
  }

  // The coordinator requests raw rows. Low-level callers may supply their own
  // result decoders, which each determine the corresponding result type.
  public executeReadBatch<TResult>(
    items: readonly ReadBatchItem<TResult>[],
    reportSavings?: (savedPhysicalQueries: number) => void,
    reportPlan?: PlanReporter,
  ): Promise<readonly TResult[]>;
  public executeReadBatch(
    items: readonly ReadBatchItem[],
    reportSavings?: (savedPhysicalQueries: number) => void,
    reportPlan?: PlanReporter,
  ): Promise<readonly unknown[]>;
  public async executeReadBatch(
    items: readonly ReadBatchItem[],
    reportSavings?: (savedPhysicalQueries: number) => void,
    reportPlan?: PlanReporter,
  ): Promise<readonly unknown[]> {
    if (items.length === 0) {
      return [];
    }

    const reporter = reportPlan ? new PgReadPlanReporter(reportPlan) : undefined;
    const coalescedPlan = planPgLookups(items, reporter);
    if (coalescedPlan) {
      const reducedResults = await this.executePhysicalReadItems(
        coalescedPlan.reducedItems,
        reporter,
      );
      const results = coalescedPlan.demultiplex(reducedResults);
      reportSavings?.(coalescedPlan.savedPhysicalQueries);
      return results;
    }

    return this.executePhysicalReadItems(items, reporter);
  }

  private async executePhysicalReadItems(
    items: readonly ReadBatchItem[],
    reporter?: PgReadPlanReporter,
  ): Promise<readonly unknown[]> {
    if (items.length === 0) {
      return [];
    }

    if (items.length === 1 && !items[0]?.driverOptions?.singletripForceJsonEnvelope) {
      const single = items[0];
      if (!single) {
        return [];
      }
      const { types: rawTypes } = single.driverOptions ?? {};
      const customTypes = rawTypes as
        | {
            readonly getTypeParser: (
              typeId: number,
              format?: "text" | "binary",
            ) => (value: string) => unknown;
          }
        | undefined;
      const isArrayMode = single.resultMode === "array";

      reporter?.emit();
      const response = await this.client.query({
        text: single.payload.sql,
        values: single.payload.params,
        ...(isArrayMode ? { rowMode: "array" } : {}),
        ...(customTypes
          ? { types: customTypes }
          : isArrayMode
            ? { types: { getTypeParser: arrayModeTextTypeParser } }
            : {}),
      });
      return [single.decodeRows(response.rows)];
    }

    const row = await this.executeEnvelope(buildPgReadEnvelope(items, reporter));
    return decodeReadEnvelope(items, row);
  }

  public prepareGuardedReads(
    guards: readonly MutationGuardSpec[],
    items: readonly ReadBatchItem<readonly unknown[]>[],
    originals?: readonly ReadBatchItem[],
    reportPlan?: PlanReporter,
  ): (
    reportSavings?: (savedPhysicalQueries: number) => void,
  ) => Promise<readonly (readonly unknown[])[]> {
    // Validate before PK reduction and include any followers removed by core.
    // Core preserves each leader's payload identity. A low-level caller may
    // supply a different physical list, which must be validated in its own right.
    assertPgGuardedReads(guards, originals ?? items);
    if (originals && originals !== items) {
      const inputs = new Set(originals.map((item) => item.payload));
      if (!items.length || items.some((item) => !inputs.delete(item.payload))) {
        assertPgGuardedReads(guards, items);
      }
    }

    const typed = items.map(guardedReadItem);
    const reporter = reportPlan ? new PgReadPlanReporter(reportPlan) : undefined;
    const grouped = typed.some((item) => item.driverOptions?.singletripForceJsonEnvelope)
      ? null
      : planPgLookups(typed, reporter);
    const physical = grouped?.reducedItems ?? typed;
    const compiled = compilePgGuardedReadEnvelope(guards, physical);
    return async (reportSavings) => {
      reporter?.emit();
      const row = await this.executeEnvelope(compiled);
      const failed = firstFailedGuard(guards, row[1]);
      if (failed) {
        throw new GuardRejectedError([failed.name]);
      }
      if (row[0] !== true && row[0] !== "t") {
        throw new Error("Missing PostgreSQL guard approval.");
      }
      const cells = decodeReadEnvelope(physical, row, 2);
      const results = grouped ? grouped.demultiplex(cells) : cells;
      if (results.length !== items.length || !results.every(Array.isArray)) {
        throw new Error("Expected one row array per guarded read.");
      }
      if (grouped) {
        reportSavings?.(grouped.savedPhysicalQueries);
      }
      return results as readonly (readonly unknown[])[];
    };
  }

  private async executeEnvelope(compiled: CompiledQueryPayload) {
    const response = await this.client.query({
      text: compiled.sql,
      values: compiled.params,
      rowMode: "array",
      types: { getTypeParser: arrayModeTextTypeParser },
    });
    return (response.rows[0] as readonly unknown[] | undefined) ?? [];
  }

  public assertIndependentWrites(steps: readonly MutationStepSpec[]): void {
    assertIndependentPgWrites(steps);
  }

  public prepareGuardedWrites(
    plan: MutationPlanSpec,
  ): () => Promise<ConnectorMutationResponse> {
    // The public compiler also supports explicit mutation builders. Require
    // direct markers here so an explicit builder can never supply the gate.
    if (
      !plan.guards.length ||
      !plan.steps.length ||
      !plan.steps.every(
        (step) => step.driverOptions?.singletripBatch instanceof PgBatchWrite,
      )
    ) {
      throw new UnsupportedCapabilityError(
        "postgresql",
        "unmarked or unguarded direct writes",
      );
    }
    const compiled = compilePgMutationPlan(plan);
    return () => this.executeCompiledMutation(plan, compiled);
  }

  public assertSnapshotReads(
    reads: readonly ReadBatchItem[],
    steps: readonly MutationStepSpec[],
  ): void {
    assertPgBatchShape({ guards: [], steps, snapshotReads: reads });
  }

  public async executeMutationPlan(
    plan: MutationPlanSpec,
  ): Promise<ConnectorMutationResponse> {
    // Data-changing CTEs must remain at the top level. A single queued
    // write can also run directly and keep the native PostgreSQL command tag.
    const direct = directWriteStep(plan);
    if (direct) {
      const { write, step } = direct;
      const rows = await write.execute(this.client, step);
      return {
        ok: true,
        failedGuards: [],
        stepRows: { [step.name]: rows as readonly (readonly unknown[])[] },
      };
    }
    return this.executeCompiledMutation(plan, compilePgMutationPlan(plan));
  }

  private async executeCompiledMutation(
    plan: MutationPlanSpec,
    compiled: CompiledQueryPayload,
  ): Promise<ConnectorMutationResponse> {
    const row = await this.executeEnvelope(compiled);
    if (row[0] === null) {
      throw new UnsupportedCapabilityError(
        "postgresql",
        "automatic guarded INSERT requires INSERT privileges on DEFAULT columns",
      );
    }
    const ok = Boolean(row[0]);
    // A custom driver parser can expose the PostgreSQL boolean as text.
    // Check the individual flags before touching counts, rows or snapshots.
    const failed = firstFailedGuard(plan.guards, row[1]);
    if (!ok || failed) {
      return {
        ok: false,
        failedGuards: failed ? [failed.name] : [],
        stepRows: {},
      };
    }

    const stepRows: Record<string, readonly (readonly unknown[])[]> = {};
    for (const [index, step] of plan.steps.entries()) {
      const batch = step.driverOptions?.singletripBatch;
      const cell = row[index + 2];
      if (batch instanceof PgBatchWrite && !step.hasReturning) {
        batch.setAffectedRows(cell);
        stepRows[step.name] = [];
      } else {
        stepRows[step.name] = parseJsonRowsPayload(
          cell,
          step,
        ) as readonly (readonly unknown[])[];
      }
    }

    const snapshotRows = parseSnapshotRows(plan, row);
    return {
      ok: true,
      failedGuards: [],
      stepRows,
      ...(snapshotRows ? { snapshotRows } : {}),
    };
  }

  public async executeUnifiedPlan(
    plan: UnifiedFusePlanSpec,
    reportPlan?: PlanReporter,
  ): Promise<ConnectorUnifiedPlanResponse> {
    const row = await this.executeEnvelope(buildPgFusePlan(plan, reportPlan));
    const ok = Boolean(row[0]);
    const rawGuards: unknown =
      typeof row[1] === "string" ? (JSON.parse(row[1]) as unknown) : row[1];
    const guardFlags = Array.isArray(rawGuards) ? (rawGuards as readonly unknown[]) : [];

    const failedGuards: string[] = [];
    if (!ok) {
      for (const [index, guard] of plan.guards.entries()) {
        if (!guardFlags[index]) {
          failedGuards.push(guard.id);
          break;
        }
      }
    }

    const stepRows: Record<string, readonly unknown[]> = {};
    let selectedReadId: string | undefined;
    for (const [index, step] of plan.steps.entries()) {
      const cell = row[index + 2];
      if (
        step.id === plan.readBranch?.whenTrue ||
        step.id === plan.readBranch?.whenFalse
      ) {
        if (cell === null) {
          continue;
        }
        if (selectedReadId) {
          throw new Error("PostgreSQL returned both arms of a conditional read.");
        }
        selectedReadId = step.id;
      }
      stepRows[step.id] =
        !step.gateOnGuardId &&
        step.hasReturning &&
        step.driverOptions?.types === pgTextTypes &&
        typeof cell === "string"
          ? parsePgReadRecords(cell, step.resultMode)
          : parseJsonRowsPayload(cell, step);
    }

    return {
      ok,
      failedGuards,
      stepRows,
      ...(selectedReadId ? { selectedReadId } : {}),
    };
  }
}
