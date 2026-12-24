import { RoundTripBudgetExceededError } from "./errors/round-trip-budget-exceeded-error.ts";
import { UnsupportedCapabilityError } from "./errors/unsupported-capability-error.ts";
import type { DatabaseConnector } from "./interfaces/database-connector.ts";
import type { MutationStepDescriptor } from "./interfaces/mutation-step-descriptor.ts";
import { KeyCoalescer } from "./key-coalescer.ts";
import { normalizeQuerySource } from "./query-source.ts";
import type { CoalescedBatchLoader } from "./types/coalesced-batch-loader.ts";
import type { GuardedReadOutcome } from "./types/guarded-read-outcome.ts";
import type { InferredStepResults } from "./types/inferred-step-results.ts";
import type { MutationGuardSpec } from "./types/mutation-guard-spec.ts";
import type { MutationOutcome } from "./types/mutation-outcome.ts";
import type { MutationPlanInput } from "./types/mutation-plan-input.ts";
import type { PendingReadEntry } from "./types/pending-read-entry.ts";
import type { QuerySource } from "./types/query-source.ts";
import type { ReadBatchItem } from "./types/read-batch-item.ts";
import type { RoundTripRecord } from "./types/round-trip-record.ts";
import type { SessionMetrics } from "./types/session-metrics.ts";
import type { SessionOptions } from "./types/session-options.ts";
import type { VerifyContextGuardsOptions } from "./types/verify-context-guards-options.ts";

export class SingleTripCoordinator {
  private static readonly QUIESCENCE_TICKS = 8;
  private readonly connector: DatabaseConnector;
  private readonly coalescer = new KeyCoalescer();
  private readonly contextGuards = new Map<string, QuerySource>();
  private readonly verifiedContextGuards = new Set<string>();
  private readonly pendingReads: PendingReadEntry[] = [];
  private readonly history: RoundTripRecord[] = [];
  private maxRoundTrips: number;
  private roundTripsUsed = 0;
  private statementsExecuted = 0;
  private flushScheduled = false;
  private quietTicksRemaining = 0;
  private activeClientLeases = 0;
  private activeAllowanceReason: string | undefined;
  private pendingFollowUpReason: string | undefined;
  private pendingFollowUpRemaining = 0;

  public constructor(connector: DatabaseConnector, options?: SessionOptions) {
    const configuredMax = options?.maxRoundTrips ?? 1;
    if (!Number.isInteger(configuredMax) || configuredMax < 0) {
      throw new Error("maxRoundTrips must be a non-negative integer.");
    }
    this.connector = connector;
    this.maxRoundTrips = configuredMax;
  }

  public get hasUnverifiedContextGuards(): boolean {
    for (const name of this.contextGuards.keys()) {
      if (!this.verifiedContextGuards.has(name)) {
        return true;
      }
    }
    return false;
  }

  public addContextGuard(name: string, guard: QuerySource): void {
    if (!name.trim()) {
      throw new Error("Context guard name cannot be empty.");
    }
    this.verifiedContextGuards.delete(name);
    this.contextGuards.set(name, guard);
  }

  public beginClientLease(): () => void {
    this.activeClientLeases += 1;
    this.quietTicksRemaining = SingleTripCoordinator.QUIESCENCE_TICKS;
    this.scheduleMicrotaskFlush();
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.activeClientLeases = Math.max(0, this.activeClientLeases - 1);
      this.quietTicksRemaining = SingleTripCoordinator.QUIESCENCE_TICKS;
    };
  }

  public enqueueRead<TResult>(item: ReadBatchItem<TResult>): Promise<TResult> {
    return new Promise<TResult>((resolve, reject) => {
      this.pendingReads.push({
        item,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.quietTicksRemaining = SingleTripCoordinator.QUIESCENCE_TICKS;
      this.scheduleMicrotaskFlush();
    });
  }

  public coalesce<TKey, TValue>(
    bucketKey: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null> {
    return this.coalescer.enqueue(bucketKey, key, loader, () => {
      this.quietTicksRemaining = SingleTripCoordinator.QUIESCENCE_TICKS;
      this.scheduleMicrotaskFlush();
    });
  }

  public async verifyContextGuards<TData = undefined>(
    options?: VerifyContextGuardsOptions<TData>,
  ): Promise<GuardedReadOutcome<string, TData>> {
    if (options?.followUpBudget) {
      const { additionalTrips, reason } = options.followUpBudget;
      if (!Number.isInteger(additionalTrips) || additionalTrips <= 0) {
        throw new Error("followUpBudget.additionalTrips must be a positive integer.");
      }
      if (!reason.trim()) {
        throw new Error("followUpBudget.reason cannot be empty.");
      }
    }

    const mergedGuards = this.collectGuards(options?.guards);
    if (mergedGuards.length === 0) {
      throw new Error(
        "verifyContextGuards() requires at least one registered context guard or explicit guard.",
      );
    }

    const guardPromises = mergedGuards.map(async (guard) => {
      const hasRow = await this.enqueueRead<boolean>({
        label: `guard:${guard.name}`,
        payload: guard.query,
        resultMode: "array",
        decodeRows: (rows) => rows.length > 0,
      });
      return { name: guard.name, passed: hasRow };
    });

    const loadPromise: Promise<TData> = options?.load
      ? options.load()
      : Promise.resolve(undefined as TData);

    const [guardOutcomes, data] = await Promise.all([
      Promise.all(guardPromises),
      loadPromise,
    ]);

    const failedGuards = guardOutcomes
      .filter((entry) => !entry.passed)
      .map((entry) => entry.name);

    if (failedGuards.length > 0) {
      return {
        ok: false,
        failedGuards,
      };
    }

    if (!options?.retainGuardsForFollowUp) {
      for (const name of this.contextGuards.keys()) {
        this.verifiedContextGuards.add(name);
      }
    }

    if (options?.followUpBudget) {
      this.maxRoundTrips += options.followUpBudget.additionalTrips;
      this.pendingFollowUpReason = options.followUpBudget.reason;
      this.pendingFollowUpRemaining += options.followUpBudget.additionalTrips;
    }

    return {
      ok: true,
      data,
    };
  }

  public async readWithGuards<TData>(
    guards: Readonly<Record<string, QuerySource>>,
    executeReads: () => Promise<TData>,
  ): Promise<GuardedReadOutcome<string, TData>> {
    const mergedGuards = this.collectGuards(guards);
    const guardPromises = mergedGuards.map(async (guard) => {
      const hasRow = await this.enqueueRead<boolean>({
        label: `guard:${guard.name}`,
        payload: guard.query,
        resultMode: "array",
        decodeRows: (rows) => rows.length > 0,
      });
      return { name: guard.name, passed: hasRow };
    });

    const [guardOutcomes, data] = await Promise.all([
      Promise.all(guardPromises),
      executeReads(),
    ]);

    const failedGuards = guardOutcomes
      .filter((entry) => !entry.passed)
      .map((entry) => entry.name);

    if (failedGuards.length > 0) {
      return {
        ok: false,
        failedGuards,
      };
    }

    return {
      ok: true,
      data,
    };
  }

  public async mutate<
    TGuards extends Readonly<Record<string, QuerySource>> = Readonly<
      Record<string, QuerySource>
    >,
    TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>> = Readonly<
      Record<string, MutationStepDescriptor<unknown>>
    >,
  >(
    planInput: MutationPlanInput<TGuards, TSteps>,
  ): Promise<MutationOutcome<string, InferredStepResults<TSteps>>> {
    if (!this.connector.capabilities.supportsAtomicMutationPlan) {
      throw new UnsupportedCapabilityError(
        this.connector.dialectName,
        "supportsAtomicMutationPlan",
      );
    }

    const stepEntries = Object.entries(planInput.steps);
    if (stepEntries.length === 0) {
      throw new Error("session.mutate() requires at least one mutation step.");
    }

    const guards = this.collectGuards(planInput.guards);
    const steps = stepEntries.map(([name, descriptor]) =>
      descriptor.toMutationStepSpec(name),
    );
    const labels = [
      ...guards.map((guard) => `guard:${guard.name}`),
      ...steps.map((step) => `mutate:${step.name}`),
    ];

    this.consumeRoundTrip("mutation-plan", guards.length + steps.length, labels);

    const response = await this.connector.executeMutationPlan({ guards, steps });
    if (!response.ok) {
      return {
        ok: false,
        failedGuards: response.failedGuards,
      };
    }

    const decodedResults: Record<string, unknown> = {};
    for (const step of steps) {
      const rawRows = response.stepRows[step.name] ?? [];
      decodedResults[step.name] = step.decodeRows(rawRows);
    }

    return {
      ok: true,
      results: decodedResults as InferredStepResults<TSteps>,
    };
  }

  public async withAdditionalBudget<TResult>(
    additionalTrips: number,
    reason: string,
    action: () => Promise<TResult>,
  ): Promise<TResult> {
    if (!Number.isInteger(additionalTrips) || additionalTrips <= 0) {
      throw new Error("additionalTrips must be a positive integer.");
    }
    if (!reason.trim()) {
      throw new Error("withAdditionalBudget requires a non-empty reason.");
    }
    this.maxRoundTrips += additionalTrips;
    const previousReason = this.activeAllowanceReason;
    this.activeAllowanceReason = reason;
    try {
      return await action();
    } finally {
      this.activeAllowanceReason = previousReason;
    }
  }

  public metrics(): SessionMetrics {
    return {
      dialect: this.connector.dialectName,
      roundTripsUsed: this.roundTripsUsed,
      maxRoundTrips: this.maxRoundTrips,
      statementsExecuted: this.statementsExecuted,
      coalescedLookups: this.coalescer.totalCoalescedLookups,
      history: [...this.history],
    };
  }

  private collectGuards(
    explicitGuards?: Readonly<Record<string, QuerySource>>,
  ): MutationGuardSpec[] {
    const specs: MutationGuardSpec[] = [];
    for (const [name, source] of this.contextGuards.entries()) {
      if (!this.verifiedContextGuards.has(name)) {
        specs.push({ name, query: normalizeQuerySource(source) });
      }
    }
    if (explicitGuards) {
      for (const [name, source] of Object.entries(explicitGuards)) {
        specs.push({ name, query: normalizeQuerySource(source) });
      }
    }
    return specs;
  }

  private scheduleMicrotaskFlush(): void {
    if (this.flushScheduled) {
      return;
    }
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.runMicrotaskPhase();
    });
  }

  private runMicrotaskPhase(): void {
    if (this.coalescer.hasPending) {
      this.quietTicksRemaining = SingleTripCoordinator.QUIESCENCE_TICKS;
      this.coalescer.dispatchAll();
      queueMicrotask(() => {
        this.runMicrotaskPhase();
      });
      return;
    }

    if (this.activeClientLeases > 0) {
      queueMicrotask(() => {
        this.runMicrotaskPhase();
      });
      return;
    }

    if (this.quietTicksRemaining > 0) {
      this.quietTicksRemaining -= 1;
      queueMicrotask(() => {
        this.runMicrotaskPhase();
      });
      return;
    }

    this.flushScheduled = false;
    if (this.pendingReads.length === 0) {
      return;
    }

    const batch = this.pendingReads.splice(0, this.pendingReads.length);
    void this.executeFlushedReads(batch);
  }

  private async executeFlushedReads(batch: readonly PendingReadEntry[]): Promise<void> {
    const labels = batch.map((entry) => entry.item.label);
    const kind = batch.length > 1 ? "read-fused" : "read-single";

    try {
      if (batch.length > 1 && !this.connector.capabilities.supportsReadFusion) {
        throw new UnsupportedCapabilityError(
          this.connector.dialectName,
          "supportsReadFusion",
        );
      }
      this.consumeRoundTrip(kind, batch.length, labels);
      const results = await this.connector.executeReadBatch(
        batch.map((entry) => entry.item),
      );
      for (const [index, entry] of batch.entries()) {
        entry.resolve(results[index]);
      }
    } catch (error: unknown) {
      for (const entry of batch) {
        entry.reject(error);
      }
    }
  }

  private consumeRoundTrip(
    kind: RoundTripRecord["kind"],
    statementCount: number,
    labels: readonly string[],
  ): void {
    if (this.roundTripsUsed >= this.maxRoundTrips) {
      throw new RoundTripBudgetExceededError({
        maxRoundTrips: this.maxRoundTrips,
        roundTripsUsed: this.roundTripsUsed,
        attemptedLabels: labels,
        history: [...this.history],
      });
    }
    this.roundTripsUsed += 1;
    this.statementsExecuted += statementCount;
    const effectiveReason = this.activeAllowanceReason ?? this.pendingFollowUpReason;
    if (!this.activeAllowanceReason && this.pendingFollowUpRemaining > 0) {
      this.pendingFollowUpRemaining -= 1;
      if (this.pendingFollowUpRemaining === 0) {
        this.pendingFollowUpReason = undefined;
      }
    }
    const record: RoundTripRecord = effectiveReason
      ? {
          index: this.roundTripsUsed,
          kind,
          statementCount,
          labels,
          allowanceReason: effectiveReason,
        }
      : {
          index: this.roundTripsUsed,
          kind,
          statementCount,
          labels,
        };
    this.history.push(record);
  }
}
