import { buildQueryFingerprint } from "./batch-read-deduplicator.ts";
import { GuardRejectedError } from "./errors/guard-rejected-error.ts";
import {
  discoverFuseCoordinator,
  runWithAmbientFuseSlot,
  tryDiscoverFuseCoordinator,
} from "./fuse-coordinator-discovery.ts";
import type { CompiledFusePlan } from "./interfaces/compiled-fuse-plan.ts";
import type { FuseInterceptor } from "./interfaces/fuse-interceptor.ts";
import type { FuseRuntimeHelper } from "./interfaces/fuse-runtime-helper.ts";
import type { MutationStepDescriptor } from "./interfaces/mutation-step-descriptor.ts";
import { KeyCoalescer } from "./key-coalescer.ts";
import { normalizeQuerySource } from "./query-source.ts";
import type { SingleTripCoordinator } from "./single-trip-coordinator.ts";
import {
  assertNoPoisonedCteParameters,
  createCteRowRef,
  createCteSymbolicResult,
  unwrapWrappedFuseError,
} from "./symbolic-cte-proxy.ts";
import type { CoalescedBatchLoader } from "./types/coalesced-batch-loader.ts";
import type { FuseGuardAst } from "./types/fuse-guard-ast.ts";
import type { FuseGuardEntry } from "./types/fuse-guard-entry.ts";
import type { FuseSequenceItem } from "./types/fuse-sequence-item.ts";
import type { FuseStepEntry } from "./types/fuse-step-entry.ts";
import type { InferredStepResults } from "./types/inferred-step-results.ts";
import type { MutationOutcome } from "./types/mutation-outcome.ts";
import type { MutationPlanInput } from "./types/mutation-plan-input.ts";
import type { QuerySource } from "./types/query-source.ts";
import type { ReadBatchItem } from "./types/read-batch-item.ts";

class ActiveFusePlanSession implements FuseInterceptor {
  public mode: "capture" | "replay" = "capture";
  public readonly steps: FuseStepEntry[] = [];
  public readonly guards: FuseGuardEntry[] = [];
  public readonly sequence: FuseSequenceItem[] = [];
  public lastCapturedStepId: string | undefined;

  private readonly coordinator: SingleTripCoordinator;
  private readonly memoValues = new Map<string, unknown>();
  private readonly captureCoalescer = new KeyCoalescer();
  private readonly replayCoalescer = new KeyCoalescer();
  private readonly replayStepIds: string[] = [];
  private readonly readStepByFingerprint = new Map<string, string>();
  private hydratedRows: Readonly<Record<string, readonly unknown[]>> = {};
  private readCounter = 0;
  private writeCounter = 0;
  private guardCounter = 0;
  private replayCursor = 0;

  public constructor(coordinator: SingleTripCoordinator) {
    this.coordinator = coordinator;
  }

  public createHelper(scopePrefix: string): FuseRuntimeHelper {
    const checkCapturing = (): boolean => this.mode === "capture";
    return {
      get isCapturing(): boolean {
        return checkCapturing();
      },
      registerGuard: (hintName: string, buildAst: () => FuseGuardAst): void => {
        if (this.mode !== "capture") {
          return;
        }
        const sanitized = hintName.replaceAll(/[^A-Za-z0-9_]/gu, "_");
        const id = `_st_g${String(this.guardCounter)}_${sanitized}`;
        this.guardCounter += 1;
        const ast = buildAst();
        this.guards.push({ id, ast });
        this.sequence.push({ type: "guard", id });
      },
      memo: <TValue>(slotKey: string, compute: () => TValue): TValue => {
        const fullKey = `${scopePrefix}:${slotKey}`;
        if (this.mode === "capture" || !this.memoValues.has(fullKey)) {
          const computed = compute();
          this.memoValues.set(fullKey, computed);
          return computed;
        }
        return this.memoValues.get(fullKey) as TValue;
      },
    };
  }

  public setReplayRows(rows: Readonly<Record<string, readonly unknown[]>>): void {
    this.hydratedRows = rows;
    this.mode = "replay";
    this.replayCursor = 0;
  }

  public onEnqueueRead<TResult>(
    item: ReadBatchItem<TResult>,
    pendingColumnMap: Readonly<Record<string, string>> | undefined,
    rawSymbolicIntercept: boolean,
  ): Promise<TResult> {
    if (this.mode === "replay") {
      const stepId = this.nextReplayStepId();
      const rawRows = this.hydratedRows[stepId] ?? [];
      return Promise.resolve(item.decodeRows(rawRows));
    }

    assertNoPoisonedCteParameters(item.payload.params, item.label);
    const dedupEnabled =
      this.coordinator.configuredOptimizer?.deduplicateExactReads ?? true;
    const fp = dedupEnabled
      ? buildQueryFingerprint(
          item.payload.sql,
          item.payload.params,
          item.resultMode,
          item.columnCastModes,
        )
      : null;
    const existingStepId = fp !== null ? this.readStepByFingerprint.get(fp) : undefined;

    if (existingStepId) {
      this.lastCapturedStepId = existingStepId;
      this.replayStepIds.push(existingStepId);
      this.coordinator.recordExternalDeduplication(1);
      if (rawSymbolicIntercept) {
        return Promise.resolve(item.decodeRows([]));
      }
      const symbolicRows = createCteSymbolicResult(existingStepId) as readonly unknown[];
      return Promise.resolve(item.decodeRows(symbolicRows));
    }

    const stepId = `_st_r${String(this.readCounter)}`;
    this.readCounter += 1;
    this.lastCapturedStepId = stepId;
    this.replayStepIds.push(stepId);
    if (fp !== null) {
      this.readStepByFingerprint.set(fp, stepId);
    }
    const effectiveMap = pendingColumnMap ?? item.fieldToColumnMap;
    const latestGuard = this.guards.at(-1);

    this.steps.push({
      id: stepId,
      kind: "read",
      label: item.label,
      payload: item.payload,
      resultMode: item.resultMode ?? "object",
      ...(item.columnCastModes ? { columnCastModes: item.columnCastModes } : {}),
      ...(effectiveMap ? { fieldToColumnMap: effectiveMap } : {}),
      hasReturning: true,
      ...(latestGuard ? { gateOnGuardId: latestGuard.id } : {}),
      decodeRows: item.decodeRows,
    });
    this.sequence.push({ type: "step", id: stepId });

    if (rawSymbolicIntercept) {
      return Promise.resolve(item.decodeRows([]));
    }
    const symbolicRows = createCteSymbolicResult(stepId) as readonly unknown[];
    return Promise.resolve(item.decodeRows(symbolicRows));
  }

  public onCoalesce<TKey, TValue>(
    bucketKey: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null> {
    if (this.mode === "replay") {
      const promise = this.replayCoalescer.enqueue(bucketKey, key, loader, () => {
        queueMicrotask(() => {
          this.replayCoalescer.dispatchAll();
        });
      });
      return promise;
    }

    return new Promise<TValue | null>((resolve, reject) => {
      const wrappedLoader: CoalescedBatchLoader<TKey, TValue> = async (keys) => {
        const beforeStepId = this.lastCapturedStepId;
        await loader(keys);
        const capturedId = this.lastCapturedStepId;
        const map = new Map<TKey, TValue>();
        if (capturedId && capturedId !== beforeStepId) {
          for (const entryKey of keys) {
            map.set(entryKey, createCteRowRef(capturedId) as TValue);
          }
        }
        return map;
      };

      this.captureCoalescer
        .enqueue(bucketKey, key, wrappedLoader, () => {
          queueMicrotask(() => {
            this.captureCoalescer.dispatchAll();
          });
        })
        .then(resolve, reject);
    });
  }

  public onMutate<
    TGuards extends Readonly<Record<string, QuerySource>>,
    TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>>,
  >(
    planInput: MutationPlanInput<TGuards, TSteps>,
    pendingColumnMap: Readonly<Record<string, string>> | undefined,
    rawSymbolicIntercept: boolean,
  ): Promise<MutationOutcome<string, InferredStepResults<TSteps>>> {
    if (this.mode === "replay") {
      const decodedResults: Record<string, unknown> = {};
      for (const [name, descriptor] of Object.entries(planInput.steps)) {
        const spec = descriptor.toMutationStepSpec(name);
        const stepId = this.nextReplayStepId();
        const rawRows = this.hydratedRows[stepId] ?? [];
        decodedResults[name] = spec.decodeRows(rawRows);
      }
      return Promise.resolve({
        ok: true,
        results: decodedResults as InferredStepResults<TSteps>,
      });
    }

    if (planInput.guards) {
      for (const [guardName, source] of Object.entries(planInput.guards)) {
        const sanitized = guardName.replaceAll(/[^A-Za-z0-9_]/gu, "_");
        const id = `_st_g${String(this.guardCounter)}_${sanitized}`;
        this.guardCounter += 1;
        this.guards.push({ id, rawQuery: normalizeQuerySource(source) });
        this.sequence.push({ type: "guard", id });
      }
    }

    this.readStepByFingerprint.clear();
    const symbolicResults: Record<string, unknown> = {};
    for (const [name, descriptor] of Object.entries(planInput.steps)) {
      const spec = descriptor.toMutationStepSpec(name);
      assertNoPoisonedCteParameters(spec.unguardedQuery.params, `mutate:${name}`);
      const stepId = `_st_w${String(this.writeCounter)}`;
      this.writeCounter += 1;
      this.lastCapturedStepId = stepId;
      this.replayStepIds.push(stepId);
      const effectiveMap = pendingColumnMap ?? spec.fieldToColumnMap;
      const latestGuard = this.guards.at(-1);

      this.steps.push({
        id: stepId,
        kind: "write",
        label: `mutate:${name}`,
        payload: spec.unguardedQuery,
        resultMode: spec.resultMode ?? "object",
        ...(spec.columnCastModes.length > 0
          ? { columnCastModes: spec.columnCastModes }
          : {}),
        ...(effectiveMap ? { fieldToColumnMap: effectiveMap } : {}),
        hasReturning: spec.hasReturning,
        ...(latestGuard ? { gateOnGuardId: latestGuard.id } : {}),
        decodeRows: spec.decodeRows,
      });
      this.sequence.push({ type: "step", id: stepId });
      symbolicResults[name] = spec.decodeRows(
        rawSymbolicIntercept
          ? []
          : (createCteSymbolicResult(stepId) as readonly unknown[]),
      );
    }

    return Promise.resolve({
      ok: true,
      results: symbolicResults as InferredStepResults<TSteps>,
    });
  }

  private nextReplayStepId(): string {
    const stepId = this.replayStepIds[this.replayCursor];
    if (!stepId) {
      throw new Error(
        "Fused replay executed more database operations than were captured in the plan.",
      );
    }
    this.replayCursor += 1;
    return stepId;
  }
}

export { discoverFuseCoordinator, tryDiscoverFuseCoordinator };

async function flushAndReplayFuseSession<TArgs extends readonly unknown[], TResult>(
  coordinator: SingleTripCoordinator,
  fuseSession: ActiveFusePlanSession,
  thisArg: unknown,
  args: TArgs,
  plan: CompiledFusePlan<TArgs, TResult>,
): Promise<TResult> {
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
    coordinator.executeUnifiedFusePlan({
      ...(plan.sourceLocation ? { sourceLocation: plan.sourceLocation } : {}),
      steps,
      guards,
      sequence,
    });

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
    coordinator.markContextGuardsVerified();
  }

  fuseSession.setReplayRows(response.stepRows);
  return plan.execute(thisArg, args, fuseSession.createHelper(plan.targetName));
}

export async function executeCompiledFusePlan<TArgs extends readonly unknown[], TResult>(
  thisArg: unknown,
  args: TArgs,
  plan: CompiledFusePlan<TArgs, TResult>,
): Promise<TResult> {
  const eagerCoordinator = tryDiscoverFuseCoordinator(thisArg, args);

  if (eagerCoordinator) {
    const existingSession = eagerCoordinator.activeFuseInterceptor as
      ActiveFusePlanSession | undefined;
    if (existingSession) {
      const nestedScope = `${plan.targetName}:${String(existingSession.steps.length)}`;
      return plan.execute(thisArg, args, existingSession.createHelper(nestedScope));
    }

    const fuseSession = new ActiveFusePlanSession(eagerCoordinator);
    eagerCoordinator.setFuseInterceptor(fuseSession);
    try {
      await plan.execute(thisArg, args, fuseSession.createHelper(plan.targetName));
      return await flushAndReplayFuseSession(
        eagerCoordinator,
        fuseSession,
        thisArg,
        args,
        plan,
      );
    } catch (error: unknown) {
      return unwrapWrappedFuseError(error);
    } finally {
      eagerCoordinator.setFuseInterceptor(undefined);
    }
  }

  let lazilyBoundCoordinator: SingleTripCoordinator | undefined;
  let lazilyBoundSession: ActiveFusePlanSession | undefined;

  return runWithAmbientFuseSlot(
    {
      bindCoordinator: (rawCoord: unknown) => {
        const coord = rawCoord as SingleTripCoordinator;
        if (!lazilyBoundCoordinator) {
          lazilyBoundCoordinator = coord;
          lazilyBoundSession = new ActiveFusePlanSession(coord);
          coord.setFuseInterceptor(lazilyBoundSession);
        }
        return lazilyBoundSession;
      },
    },
    async () => {
      try {
        const ambientHelper: FuseRuntimeHelper = {
          get isCapturing(): boolean {
            return lazilyBoundSession ? lazilyBoundSession.mode === "capture" : true;
          },
          registerGuard: (hintName, buildAst) => {
            lazilyBoundSession
              ?.createHelper(plan.targetName)
              .registerGuard(hintName, buildAst);
          },
          memo: (slotKey, compute) =>
            lazilyBoundSession
              ? lazilyBoundSession.createHelper(plan.targetName).memo(slotKey, compute)
              : compute(),
        };

        const captureReturn = await plan.execute(thisArg, args, ambientHelper);
        if (!lazilyBoundCoordinator || !lazilyBoundSession) {
          return captureReturn;
        }
        return await flushAndReplayFuseSession(
          lazilyBoundCoordinator,
          lazilyBoundSession,
          thisArg,
          args,
          plan,
        );
      } catch (error: unknown) {
        return unwrapWrappedFuseError(error);
      } finally {
        lazilyBoundCoordinator?.setFuseInterceptor(undefined);
      }
    },
  );
}
