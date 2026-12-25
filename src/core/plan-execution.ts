import type { ContextGuards } from "./context-guards.ts";
import { UnsupportedCapabilityError } from "./errors/unsupported-capability-error.ts";
import type { PlanAttempt } from "./execution-history.ts";
import { usesFlowExpressions } from "./fuse-scalar.ts";
import type { GuardedReadScope } from "./guarded-read-scope.ts";
import type { DatabaseConnector } from "./interfaces/database-connector.ts";
import type { MutationStepDescriptor } from "./interfaces/mutation-step-descriptor.ts";
import type { RoundTripBudgetTracker } from "./round-trip-budget-tracker.ts";
import { setColumn } from "./set-column.ts";
import type { InferredStepResults } from "./types/inferred-step-results.ts";
import type { MutationOutcome } from "./types/mutation-outcome.ts";
import type { MutationPlanInput } from "./types/mutation-plan-input.ts";
import type { QuerySource } from "./types/query-source.ts";
import type { UnifiedFusePlanSpec } from "./types/unified-fuse-plan-spec.ts";

export async function executeMutation<
  TGuards extends Readonly<Record<string, QuerySource>>,
  TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>>,
>(
  connector: DatabaseConnector,
  budget: RoundTripBudgetTracker,
  context: ContextGuards,
  input: MutationPlanInput<TGuards, TSteps>,
  source: "mutation" | "writes",
): Promise<MutationOutcome<string, InferredStepResults<TSteps>>> {
  const attempt = budget.plans.begin(source);
  try {
    if (!connector.capabilities.supportsAtomicMutationPlan) {
      throw new UnsupportedCapabilityError(
        connector.dialectName,
        "supportsAtomicMutationPlan",
      );
    }
    const entries = Object.entries(input.steps);
    if (!entries.length) {
      throw new Error("session.mutate() requires at least one mutation step.");
    }
    const guards = context.collect(input.guards);
    attempt.describe([
      ...guards.map((guard) => ({ kind: "guard" as const, label: guard.name })),
      ...entries.map(([label]) => ({ kind: "write" as const, label })),
    ]);
    const steps = entries.map(([name, descriptor]) =>
      descriptor.toMutationStepSpec(name),
    );
    const labels = [
      ...guards.map((guard) => `guard:${guard.name}`),
      ...steps.map((step) => `mutate:${step.name}`),
    ];
    attempt.trip = budget.consume("mutation-plan", labels.length, labels);
    const response = await connector.executeMutationPlan({ guards, steps });
    if (!response.ok) {
      attempt.deny(response.failedGuards);
      return { ok: false, failedGuards: response.failedGuards };
    }
    const results: Record<string, unknown> = {};
    for (const step of steps) {
      setColumn(results, step.name, step.decodeRows(response.stepRows[step.name] ?? []));
    }
    attempt.complete();
    return { ok: true, results: results as InferredStepResults<TSteps> };
  } catch (error: unknown) {
    attempt.fail(error);
    throw error;
  }
}

function guardLabel(id: string) {
  return id.replace(/^_st_ctx_\d+_/u, "");
}

function describeStage(attempt: PlanAttempt, plan: UnifiedFusePlanSpec) {
  const duplicates = plan.duplicateReads ?? [];
  attempt.describe([
    ...plan.guards.map(({ id }) => ({ kind: "guard" as const, label: guardLabel(id) })),
    ...plan.steps.map(({ kind, label }) => ({ kind, label })),
    ...duplicates.map(({ label }) => ({ kind: "read" as const, label })),
  ]);
  if (duplicates.length) {
    const leaders = new Map(
      plan.steps.map((step, index) => [step.id, index + plan.guards.length]),
    );
    for (const [index, duplicate] of duplicates.entries()) {
      const leader = leaders.get(duplicate.leaderId);
      if (leader !== undefined) {
        attempt.optimize("deduplication", [
          leader,
          plan.guards.length + plan.steps.length + index,
        ]);
      }
    }
  }
}

export async function executeStage(
  connector: DatabaseConnector,
  budget: RoundTripBudgetTracker,
  scope: GuardedReadScope,
  plan: UnifiedFusePlanSpec,
) {
  const attempt = budget.plans.begin("fused");
  try {
    describeStage(attempt, plan);
    if (
      !connector.capabilities.supportsUnifiedFusePlan ||
      !connector.executeUnifiedPlan
    ) {
      throw new UnsupportedCapabilityError(
        connector.dialectName,
        "supportsUnifiedFusePlan",
      );
    }
    if (!connector.capabilities.supportsFlowExpressions && usesFlowExpressions(plan)) {
      throw new UnsupportedCapabilityError(
        connector.dialectName,
        "supportsFlowExpressions",
      );
    }
    const labels = [
      ...plan.guards.map((guard) => `guard:${guard.id}`),
      ...plan.steps.map((step) => step.label),
    ];
    const hasWrites = plan.steps.some((step) => step.kind === "write");
    if (hasWrites) {
      scope.assertWriteAllowed();
    }
    const kind = hasWrites
      ? "mutation-plan"
      : labels.length > 1
        ? "read-fused"
        : "read-single";
    attempt.trip = budget.consume(kind, labels.length, labels);
    const response = await connector.executeUnifiedPlan(
      plan,
      attempt.reporter(plan.guards.length),
    );
    const failed = response.failedGuards.map(guardLabel);
    if (response.failedGuards.some((id) => id.startsWith("_st_ctx_"))) {
      attempt.deny(failed);
    } else {
      attempt.complete(failed);
    }
    return response;
  } catch (error: unknown) {
    attempt.fail(error);
    throw error;
  }
}
