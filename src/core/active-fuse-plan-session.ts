import { SINGLETRIP_COORDINATOR_SYMBOL } from "./coordinator-symbol.ts";
import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import { copyBatchInputs } from "./input-batch.ts";
import { adaptCanonicalAstRows } from "./canonical-row-remapper.ts";
import { FuseReadBranch } from "./fuse-read-branch.ts";
import { FuseScalar } from "./fuse-scalar.ts";
import type { FuseInterceptor } from "./interfaces/fuse-interceptor.ts";
import type { FuseRuntimeHelper } from "./interfaces/fuse-runtime-helper.ts";
import type { MutationStepDescriptor } from "./interfaces/mutation-step-descriptor.ts";
import { KeyCoalescer } from "./key-coalescer.ts";
import { assertBindableParameters } from "./nested-inputs.ts";
import { normalizeQuerySource } from "./query-source.ts";
import type { SingleTripCoordinator } from "./single-trip-coordinator.ts";
import { createCteRowRef, createCteSymbolicResult } from "./symbolic-cte-proxy.ts";
import type { CanonicalReadAst } from "./types/canonical-read-ast.ts";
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

export class ActiveFusePlanSession implements FuseInterceptor {
  public replayOnlyGuard: string | undefined;
  public mode: "capture" | "replay" = "capture";
  public readonly duplicateReads: { leaderId: string; label: string }[] = [];
  public readonly steps: FuseStepEntry[] = [];
  public readonly guards: FuseGuardEntry[] = [];
  public readonly sequence: FuseSequenceItem[] = [];
  public lastCapturedStepId: string | undefined;

  private boundCoordinator: SingleTripCoordinator | undefined;
  private released = false;
  private invocation = 0;
  private readonly memoValues = new Map<string, unknown>();
  private readonly captureCoalescer = new KeyCoalescer();
  private readonly replayCoalescer = new KeyCoalescer();
  private readonly replayEntries: {
    readonly stepId: string;
    readonly leaderAst: CanonicalReadAst | null;
    readonly leaderMode: "array" | "object";
    readonly followerAst: CanonicalReadAst | null;
    readonly followerMode: "array" | "object";
  }[] = [];
  private readonly readStepByFingerprint = new Map<
    string,
    {
      readonly stepId: string;
      readonly ast: CanonicalReadAst | null;
      readonly mode: "array" | "object";
      readonly driverTypes: unknown;
    }
  >();
  private hydratedRows: Readonly<Record<string, readonly unknown[]>> = {};
  private readCounter = 0;
  private writeCounter = 0;
  private guardCounter = 0;
  private readonly mutationGuardNames = new Map<string, string>();
  private failedMutationGuards: readonly string[] = [];
  private replayCursor = 0;
  public readonly branch = new FuseReadBranch(this.steps, () => ({
    nextId: this.replayEntries[this.replayCursor]?.stepId,
    skip: () => {
      this.nextReplayEntry();
    },
  }));

  public get coordinator(): SingleTripCoordinator | undefined {
    return this.boundCoordinator;
  }

  public get active(): boolean {
    return !this.released;
  }

  public bindCoordinator(candidate: unknown): this | undefined {
    if (this.released || (this.boundCoordinator && candidate !== this.boundCoordinator)) {
      return undefined;
    }
    if (!this.boundCoordinator) {
      this.boundCoordinator = candidate as SingleTripCoordinator;
      this.boundCoordinator.setFuseInterceptor(this);
    }
    return this;
  }

  public release(): void {
    this.released = true;
    this.boundCoordinator?.setFuseInterceptor(undefined);
  }

  private assertGuardBeforeWrites(location: string): void {
    if (this.writeCounter > 0) {
      throw new UnfusableBarrierError(
        location,
        "Declare mutation guards before the first write or split the workflow into stages.",
      );
    }
  }

  public createHelper(targetName: string): FuseRuntimeHelper {
    // Both passes enter helpers in call order. The number of physical SQL steps
    // is already final on replay and can also change through read deduplication.
    const scopePrefix = `${String(this.invocation)}:${targetName}`;
    this.invocation += 1;
    const occurrences = new Map<string, number>();
    const checkCapturing = (): boolean => this.mode === "capture";
    return {
      batchInputs: (input) => copyBatchInputs(input, targetName),
      get isCapturing(): boolean {
        return checkCapturing();
      },
      choose: (...args) => FuseScalar.choose(...args),
      count: (rows) => FuseScalar.count(rows),
      arithmetic: (...args) => FuseScalar.arithmetic(...args),
      branch: (...args) => this.branch.run(...args),
      requireBound: <T>(value: T): T => {
        const coordinator = (
          value as Partial<Record<symbol, SingleTripCoordinator>> | null
        )?.[SINGLETRIP_COORDINATOR_SYMBOL];
        if (coordinator?.activeFuseInterceptor !== this) {
          throw new UnfusableBarrierError(
            targetName,
            "This query requires a client bound to the same SingleTrip session.",
          );
        }
        return value;
      },
      registerGuard: (hintName: string, buildAst: () => FuseGuardAst): void => {
        if (this.mode !== "capture") {
          return;
        }
        this.branch.assertAllowed();
        this.assertGuardBeforeWrites(targetName);
        const sanitized = hintName.replaceAll(/[^A-Za-z0-9_]/gu, "_");
        const id = `_st_g${String(this.guardCounter)}_${sanitized}`;
        this.guardCounter += 1;
        const ast = buildAst();
        this.guards.push({ id, ast });
        this.sequence.push({ type: "guard", id });
      },
      memo: <TValue>(slotKey: string, compute: () => TValue): TValue => {
        const occurrence = occurrences.get(slotKey) ?? 0;
        occurrences.set(slotKey, occurrence + 1);
        const fullKey = `${scopePrefix}:${slotKey}:${String(occurrence)}`;
        if (this.mode === "capture" || !this.memoValues.has(fullKey)) {
          const computed = compute();
          this.memoValues.set(fullKey, computed);
          return computed;
        }
        return this.memoValues.get(fullKey) as TValue;
      },
    };
  }

  public setReplayRows(
    rows: Readonly<Record<string, readonly unknown[]>>,
    failedGuards: readonly string[] = [],
    selectedReadId?: string,
  ): void {
    this.hydratedRows = rows;
    this.branch.beginReplay(selectedReadId);
    this.failedMutationGuards = failedGuards
      .map((id) => this.mutationGuardNames.get(id))
      .filter((name) => name !== undefined);
    this.mode = "replay";
    this.replayCursor = 0;
    this.invocation = 0;
  }

  public onEnqueueRead<TResult>(
    item: ReadBatchItem<TResult>,
    pendingColumnMap: Readonly<Record<string, string>> | undefined,
    rawSymbolicIntercept: boolean,
  ): Promise<TResult> {
    if (this.mode === "replay") {
      const entry = this.nextReplayEntry();
      const rawRows = this.hydratedRows[entry.stepId] ?? [];
      const adapted = adaptCanonicalAstRows({
        leaderRows: rawRows,
        leaderAst: entry.leaderAst,
        leaderMode: entry.leaderMode,
        followerAst: entry.followerAst,
        followerMode: entry.followerMode,
      });
      return Promise.resolve(item.decodeRows(adapted));
    }

    this.branch.assertAllowed(true);
    assertBindableParameters(item.payload.params, item.label);
    const coordinator = this.boundCoordinator;
    if (!coordinator) {
      throw new Error("Cannot capture a read without a bound coordinator.");
    }
    const itemMode = item.resultMode ?? "object";
    const driverTypes = item.driverOptions?.types;
    const { key: fp, ast } = this.branch.capturing
      ? { key: null, ast: null }
      : coordinator.readDedupKey(item);
    const existing = fp !== null ? this.readStepByFingerprint.get(fp) : undefined;

    if (existing && existing.driverTypes === driverTypes) {
      this.lastCapturedStepId = existing.stepId;
      this.replayEntries.push({
        stepId: existing.stepId,
        leaderAst: existing.ast,
        leaderMode: existing.mode,
        followerAst: ast,
        followerMode: itemMode,
      });
      this.duplicateReads.push({ leaderId: existing.stepId, label: item.label });
      coordinator.recordExternalDeduplication(1);
      return Promise.resolve(
        item.decodeRows(
          rawSymbolicIntercept
            ? []
            : (createCteSymbolicResult(existing.stepId) as readonly unknown[]),
        ),
      );
    }

    const stepId = `_st_r${String(this.readCounter)}`;
    this.readCounter += 1;
    this.lastCapturedStepId = stepId;
    this.replayEntries.push({
      stepId,
      leaderAst: ast,
      leaderMode: itemMode,
      followerAst: ast,
      followerMode: itemMode,
    });
    if (fp !== null) {
      this.readStepByFingerprint.set(fp, { stepId, ast, mode: itemMode, driverTypes });
    }
    const effectiveMap = pendingColumnMap ?? item.fieldToColumnMap;
    const latestGuard = this.guards.at(-1);

    this.steps.push({
      id: stepId,
      kind: "read",
      label: item.label,
      payload: item.payload,
      resultMode: itemMode,
      ...(item.driverOptions ? { driverOptions: item.driverOptions } : {}),
      ...(item.columnCastModes ? { columnCastModes: item.columnCastModes } : {}),
      ...(effectiveMap ? { fieldToColumnMap: effectiveMap } : {}),
      hasReturning: true,
      ...(latestGuard ? { gateOnGuardId: latestGuard.id } : {}),
      decodeRows: item.decodeRows,
    });
    this.sequence.push({ type: "step", id: stepId });

    return Promise.resolve(
      item.decodeRows(
        rawSymbolicIntercept
          ? []
          : (createCteSymbolicResult(stepId) as readonly unknown[]),
      ),
    );
  }

  public onCoalesce<TKey, TValue>(
    bucketKey: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null> {
    if (this.mode === "replay") {
      return this.replayCoalescer.enqueue(bucketKey, key, loader, () => {
        queueMicrotask(() => {
          this.replayCoalescer.dispatchAll();
        });
      });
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
        const rawRows = this.hydratedRows[this.nextReplayEntry().stepId] ?? [];
        if (!this.failedMutationGuards.length) {
          decodedResults[name] = spec.decodeRows(rawRows);
        }
      }
      // A raw mutation guard gates every write in this atomic stage.
      if (this.failedMutationGuards.length) {
        return Promise.resolve({ ok: false, failedGuards: this.failedMutationGuards });
      }
      return Promise.resolve({
        ok: true,
        results: decodedResults as InferredStepResults<TSteps>,
      });
    }

    this.branch.assertAllowed();
    if (planInput.guards) {
      for (const [guardName, source] of Object.entries(planInput.guards)) {
        this.assertGuardBeforeWrites("session.mutate");
        const sanitized = guardName.replaceAll(/[^A-Za-z0-9_]/gu, "_");
        const id = `_st_g${String(this.guardCounter)}_${sanitized}`;
        this.guardCounter += 1;
        this.mutationGuardNames.set(id, guardName);
        this.guards.push({ id, rawQuery: normalizeQuerySource(source) });
        this.sequence.push({ type: "guard", id });
      }
    }

    this.readStepByFingerprint.clear();
    const symbolicResults: Record<string, unknown> = {};
    for (const [name, descriptor] of Object.entries(planInput.steps)) {
      const spec = descriptor.toMutationStepSpec(name);
      assertBindableParameters(spec.unguardedQuery.params, `mutate:${name}`);
      const stepId = `_st_w${String(this.writeCounter)}`;
      this.writeCounter += 1;
      this.lastCapturedStepId = stepId;
      this.replayEntries.push({
        stepId,
        leaderAst: null,
        leaderMode: "object",
        followerAst: null,
        followerMode: "object",
      });
      const effectiveMap = pendingColumnMap ?? spec.fieldToColumnMap;
      const latestGuard = this.guards.at(-1);

      this.steps.push({
        id: stepId,
        kind: "write",
        label: `mutate:${name}`,
        payload: spec.unguardedQuery,
        resultMode: spec.resultMode ?? "object",
        ...(spec.driverOptions ? { driverOptions: spec.driverOptions } : {}),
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

  private nextReplayEntry() {
    const entry = this.replayEntries[this.replayCursor];
    if (!entry) {
      throw new Error(
        "Fused replay executed more database operations than were captured in the plan.",
      );
    }
    this.replayCursor += 1;
    return entry;
  }
}
