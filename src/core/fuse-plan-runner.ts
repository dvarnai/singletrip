import { ActiveFusePlanSession } from "./active-fuse-plan-session.ts";
import { getAmbientFuseSlot } from "./ambient-fuse-storage.ts";
import { FUSE_DISPATCH } from "./coordinator-symbol.ts";
import { GuardRejectedError } from "./errors/guard-rejected-error.ts";
import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import {
  discoverFuseCoordinator,
  runWithAmbientFuseSlot,
  tryDiscoverFuseCoordinator,
} from "./fuse-coordinator-discovery.ts";
import type { CompiledFusePlan } from "./interfaces/compiled-fuse-plan.ts";
import type { SingleTripCoordinator } from "./single-trip-coordinator.ts";
import { assertNestedInputs } from "./nested-inputs.ts";
import { unwrapWrappedFuseError } from "./symbolic-cte-proxy.ts";
import type { FuseGuardEntry } from "./types/fuse-guard-entry.ts";
import type { FuseSequenceItem } from "./types/fuse-sequence-item.ts";

export { discoverFuseCoordinator, tryDiscoverFuseCoordinator };

/** Generated before any statement in a function that requires a stage boundary. */
export function assertStandaloneFusePlan(
  thisArg: unknown,
  args: readonly unknown[],
  plan: { readonly marker: "__singletrip_compiled__"; readonly sourceLocation: string },
): void {
  // A nested service can hide its session or receive a different coordinator.
  // Check the caller's context first, even before its first database operation.
  if (
    getAmbientFuseSlot() ||
    tryDiscoverFuseCoordinator(thisArg, args)?.activeFuseInterceptor
  ) {
    throw new UnfusableBarrierError(
      plan.sourceLocation,
      "A plan with a barrier, multiple stages, conditional queries, input batches or complex parameter binding must run as the outermost workflow.",
    );
  }
}

function validateCapturedSteps(
  session: ActiveFusePlanSession,
  hasWrites: boolean,
  location: string,
): void {
  let wrote = false;
  for (const step of session.steps) {
    if (step.kind === "read" && wrote) {
      throw new UnfusableBarrierError(
        location,
        "A helper captured a read after mutation. Use RETURNING or split the workflow into separate stages.",
      );
    }
    if (step.kind !== "write") {
      continue;
    }
    if (session.replayOnlyGuard) {
      throw new UnfusableBarrierError(
        session.replayOnlyGuard,
        "A JavaScript guard can only run during replay. Evaluate it in a separate stage before the mutation.",
      );
    }
    if (!hasWrites) {
      throw new UnfusableBarrierError(
        location,
        "A helper captured a mutation in a read-only stage. Declare the call /* @singletrip-replayable write */ or use a direct session mutation.",
      );
    }
    wrote = true;
  }
}

async function flushAndReplayFuseSession<TArgs extends readonly unknown[], TResult>(
  coordinator: SingleTripCoordinator,
  fuseSession: ActiveFusePlanSession,
  thisArg: unknown,
  args: TArgs,
  plan: CompiledFusePlan<TArgs, TResult>,
): Promise<TResult> {
  validateCapturedSteps(
    fuseSession,
    plan.hasWrites,
    plan.sourceLocation ?? plan.targetName,
  );
  const pendingContextGuards = coordinator.collectPendingContextGuards();
  if (fuseSession.steps.length === 0 && pendingContextGuards.length === 0) {
    fuseSession.setReplayRows({});
    return plan.execute(thisArg, args, fuseSession.createHelper(plan.targetName));
  }

  const contextGuardIdToName = new Map<string, string>();
  const contextGuardEntries: FuseGuardEntry[] = pendingContextGuards.map((guard, idx) => {
    const id = `_st_ctx_${String(idx)}_${guard.name}`;
    contextGuardIdToName.set(id, guard.name);
    return { id, rawQuery: guard.query };
  });

  const lastCtxGuardId = contextGuardEntries.at(-1)?.id;
  const steps = lastCtxGuardId
    ? fuseSession.steps.map((s) =>
        s.gateOnGuardId ? s : { ...s, gateOnGuardId: lastCtxGuardId },
      )
    : fuseSession.steps;

  const guards = [...contextGuardEntries, ...fuseSession.guards];
  const sequence: FuseSequenceItem[] = [
    ...contextGuardEntries.map((e): FuseSequenceItem => ({ type: "guard", id: e.id })),
    ...fuseSession.sequence,
  ];

  const runUnified = () =>
    coordinator.executeUnifiedFusePlan(
      {
        ...(plan.sourceLocation ? { sourceLocation: plan.sourceLocation } : {}),
        ...(fuseSession.branch.plan ? { readBranch: fuseSession.branch.plan } : {}),
        steps,
        ...(fuseSession.duplicateReads.length
          ? { duplicateReads: fuseSession.duplicateReads }
          : {}),
        guards,
        sequence,
      },
      FUSE_DISPATCH,
    );

  const response = plan.stageAllowance
    ? await coordinator.withAdditionalBudget(
        plan.stageAllowance.additionalTrips,
        plan.stageAllowance.reason,
        runUnified,
      )
    : await runUnified();

  const failedContextNames = response.failedGuards
    .map((id) => contextGuardIdToName.get(id))
    .filter((name): name is string => name !== undefined);

  if (failedContextNames.length > 0) {
    throw new GuardRejectedError(failedContextNames);
  }

  if (pendingContextGuards.length > 0 && response.ok) {
    coordinator.markContextGuardsVerified(pendingContextGuards);
  }

  fuseSession.setReplayRows(
    response.stepRows,
    response.failedGuards,
    response.selectedReadId,
  );
  return plan.execute(thisArg, args, fuseSession.createHelper(plan.targetName));
}

export async function executeCompiledFusePlan<TArgs extends readonly unknown[], TResult>(
  thisArg: unknown,
  args: TArgs,
  plan: CompiledFusePlan<TArgs, TResult>,
): Promise<TResult> {
  const eagerCoordinator = tryDiscoverFuseCoordinator(thisArg, args);

  const existingSession = eagerCoordinator
    ? eagerCoordinator.activeFuseInterceptor
    : getAmbientFuseSlot();
  if (existingSession instanceof ActiveFusePlanSession) {
    if (existingSession.mode === "capture" && plan.concreteInputIndices) {
      assertNestedInputs(
        args,
        plan.concreteInputIndices,
        plan.sourceLocation ?? plan.targetName,
      );
    }
    if (plan.hasReplayOnlyGuard && existingSession.mode === "capture") {
      existingSession.replayOnlyGuard = plan.sourceLocation ?? plan.targetName;
    }
    // Nested calls already run in the ambient capture or replay context.
    return plan.execute(thisArg, args, existingSession.createHelper(plan.targetName));
  }

  // Allocate the plan before capture, even if a private field or a route-local
  // lookup only reveals the coordinator at the first database operation.
  const fuseSession = new ActiveFusePlanSession();
  if (plan.hasReplayOnlyGuard) {
    fuseSession.replayOnlyGuard = plan.sourceLocation ?? plan.targetName;
  }
  if (eagerCoordinator) {
    fuseSession.bindCoordinator(eagerCoordinator);
  }
  return runWithAmbientFuseSlot(fuseSession, async () => {
    try {
      const captured = await plan.execute(
        thisArg,
        args,
        fuseSession.createHelper(plan.targetName),
      );
      const coordinator = fuseSession.coordinator;
      if (!coordinator) {
        return captured;
      }
      return await flushAndReplayFuseSession(
        coordinator,
        fuseSession,
        thisArg,
        args,
        plan,
      );
    } catch (error: unknown) {
      return unwrapWrappedFuseError(error);
    } finally {
      fuseSession.release();
    }
  });
}
