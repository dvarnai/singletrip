import { resolveFuseInterceptor } from "./ambient-fuse-storage.ts";
import { computeReadItemDedupKey } from "./batch-read-deduplicator.ts";
import { BudgetedReadQueue } from "./budgeted-read-queue.ts";
import { executeOptimizedReadBatchFlush } from "./canonical-row-remapper.ts";
import { FUSE_DISPATCH } from "./coordinator-symbol.ts";
import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import { UnsupportedCapabilityError } from "./errors/unsupported-capability-error.ts";
import { GuardedReadScope } from "./guarded-read-scope.ts";
import { usesFlowExpressions } from "./fuse-scalar.ts";
import type { DatabaseConnector } from "./interfaces/database-connector.ts";
import type { FuseInterceptor } from "./interfaces/fuse-interceptor.ts";
import type { MutationStepDescriptor } from "./interfaces/mutation-step-descriptor.ts";
import type { SchemaMetadataProvider } from "./interfaces/schema-metadata-provider.ts";
import { KeyCoalescer } from "./key-coalescer.ts";
import { normalizeQuerySource } from "./query-source.ts";
import { RoundTripBudgetTracker } from "./round-trip-budget-tracker.ts";
import type { CoalescedBatchLoader } from "./types/coalesced-batch-loader.ts";
import type { ConnectorUnifiedPlanResponse } from "./types/connector-unified-plan-response.ts";
import type { GuardedReadOutcome } from "./types/guarded-read-outcome.ts";
import type { InferredStepResults } from "./types/inferred-step-results.ts";
import type { MutationGuardSpec } from "./types/mutation-guard-spec.ts";
import type { MutationOutcome } from "./types/mutation-outcome.ts";
import type { MutationPlanInput } from "./types/mutation-plan-input.ts";
import type { QuerySource } from "./types/query-source.ts";
import type { ReadBatchItem } from "./types/read-batch-item.ts";
import type { SessionMetrics } from "./types/session-metrics.ts";
import type { SessionOptions } from "./types/session-options.ts";
import type { TableOptimizerMetadata } from "./types/table-optimizer-metadata.ts";
import type { UnifiedFusePlanSpec } from "./types/unified-fuse-plan-spec.ts";
import type { VerifyContextGuardsOptions } from "./types/verify-context-guards-options.ts";

export class SingleTripCoordinator {
  private static readonly QUIESCENCE_TICKS = 8;
  private readonly connector: DatabaseConnector;
  private readonly budget: RoundTripBudgetTracker;
  private readonly coalescer = new KeyCoalescer();
  private readonly guardedReads = new GuardedReadScope();
  private readonly contextGuards = new Map<string, QuerySource>();
  private readonly verifiedContextGuards = new Set<string>();
  private readonly pendingReads = new BudgetedReadQueue();
  private flushScheduled = false;
  private quietTicksRemaining = 0;
  private readonly columnNameResolver: ((jsProperty: string) => string) | undefined;
  private readonly optimizerOptions: SessionOptions["optimizer"];
  private schemaMetadata: Record<string, TableOptimizerMetadata>;
  private fuseInterceptor: FuseInterceptor | undefined;
  private pendingFuseColumnMap: Readonly<Record<string, string>> | undefined;
  private pendingFuseRawSymbolic = false;

  public constructor(connector: DatabaseConnector, options?: SessionOptions) {
    this.connector = connector;
    this.budget = new RoundTripBudgetTracker(options?.maxRoundTrips ?? 1);
    this.columnNameResolver = options?.columnNameResolver;
    this.optimizerOptions = options?.optimizer;
    this.schemaMetadata = {};
    if (options?.schemaMetadata) {
      this.registerSchemaMetadata(options.schemaMetadata);
    }
  }

  public registerSchemaMetadata(
    source: Readonly<Record<string, TableOptimizerMetadata>> | SchemaMetadataProvider,
  ): void {
    const resolved =
      typeof (source as SchemaMetadataProvider).extractSchemaMetadata === "function"
        ? (source as SchemaMetadataProvider).extractSchemaMetadata()
        : (source as Readonly<Record<string, TableOptimizerMetadata>>);
    this.schemaMetadata = { ...this.schemaMetadata, ...resolved };
  }

  public get registeredSchemaMetadata(): Readonly<
    Record<string, TableOptimizerMetadata>
  > {
    return this.schemaMetadata;
  }

  public get configuredOptimizer(): SessionOptions["optimizer"] {
    return this.optimizerOptions;
  }

  public recordExternalDeduplication(count: number): void {
    this.budget.recordDeduplicatedLogicalOnly(count);
  }

  public canonicalizeReadPayload(payload: {
    readonly sql: string;
    readonly params: readonly unknown[];
  }) {
    return this.connector.canonicalizeRead?.(payload) ?? null;
  }

  public readDedupKey(item: ReadBatchItem) {
    return this.optimizerOptions?.deduplicateExactReads === false
      ? { key: null, ast: null }
      : computeReadItemDedupKey(item, this.connector);
  }

  public get activeFuseInterceptor(): FuseInterceptor | undefined {
    return resolveFuseInterceptor(this, this.fuseInterceptor);
  }

  public get isInsideFusePlan(): boolean {
    return this.activeFuseInterceptor !== undefined;
  }

  public get isInsideFuseCapture(): boolean {
    return this.activeFuseInterceptor?.mode === "capture";
  }

  public setFuseInterceptor(interceptor: FuseInterceptor | undefined): void {
    this.fuseInterceptor = interceptor;
    this.pendingFuseColumnMap = undefined;
    this.pendingFuseRawSymbolic = false;
  }

  public setNextQueryFuseMetadata(metadata: {
    readonly fieldToColumnMap?: Readonly<Record<string, string>>;
    readonly rawSymbolic?: boolean;
  }): void {
    this.pendingFuseColumnMap = metadata.fieldToColumnMap;
    this.pendingFuseRawSymbolic = metadata.rawSymbolic ?? false;
  }

  public collectPendingContextGuards(): readonly MutationGuardSpec[] {
    return this.collectGuards();
  }

  public markContextGuardsVerified(): void {
    for (const name of this.contextGuards.keys()) {
      this.verifiedContextGuards.add(name);
    }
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
    // A checkout signals driver activity, but the client may await I/O or a
    // pending read before its first query. Only extend the bounded batch window.
    this.quietTicksRemaining = SingleTripCoordinator.QUIESCENCE_TICKS;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.quietTicksRemaining = SingleTripCoordinator.QUIESCENCE_TICKS;
    };
  }

  public enqueueRead<TResult>(item: ReadBatchItem<TResult>): Promise<TResult> {
    const activeFuse = this.activeFuseInterceptor;
    if (activeFuse) {
      const colMap = this.pendingFuseColumnMap;
      const rawSymbolic = this.pendingFuseRawSymbolic;
      this.pendingFuseColumnMap = undefined;
      this.pendingFuseRawSymbolic = false;
      return activeFuse.onEnqueueRead(item, colMap, rawSymbolic);
    }
    return new Promise<TResult>((resolve, reject) => {
      this.pendingReads.enqueue({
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
    const activeFuse = this.activeFuseInterceptor;
    if (activeFuse) {
      return activeFuse.onCoalesce(bucketKey, key, loader);
    }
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

    const outcome = await this.evaluateGuardsAndReads(
      mergedGuards,
      options?.load ?? (() => Promise.resolve(undefined as TData)),
    );
    if (!outcome.ok) {
      return outcome;
    }

    if (!options?.retainGuardsForFollowUp) {
      this.markContextGuardsVerified();
    }
    if (options?.followUpBudget) {
      this.budget.grantFollowUpBudget(
        options.followUpBudget.additionalTrips,
        options.followUpBudget.reason,
      );
    }
    return outcome;
  }

  public readWithGuards<TData>(
    guards: Readonly<Record<string, QuerySource>>,
    executeReads: () => Promise<TData>,
  ): Promise<GuardedReadOutcome<string, TData>> {
    return this.evaluateGuardsAndReads(this.collectGuards(guards), executeReads);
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
    this.guardedReads.assertWriteAllowed();
    const activeFuse = this.activeFuseInterceptor;
    if (activeFuse) {
      const colMap = this.pendingFuseColumnMap;
      const rawSymbolic = this.pendingFuseRawSymbolic;
      this.pendingFuseColumnMap = undefined;
      this.pendingFuseRawSymbolic = false;
      return activeFuse.onMutate(planInput, colMap, rawSymbolic);
    }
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

    this.budget.consume("mutation-plan", guards.length + steps.length, labels);

    const response = await this.connector.executeMutationPlan({ guards, steps });
    if (!response.ok) {
      return { ok: false, failedGuards: response.failedGuards };
    }

    const decodedResults: Record<string, unknown> = {};
    for (const step of steps) {
      decodedResults[step.name] = step.decodeRows(response.stepRows[step.name] ?? []);
    }
    return { ok: true, results: decodedResults as InferredStepResults<TSteps> };
  }

  public async executeUnifiedFusePlan(
    plan: UnifiedFusePlanSpec,
    issuer?: typeof FUSE_DISPATCH,
  ): Promise<ConnectorUnifiedPlanResponse> {
    if (this.activeFuseInterceptor && issuer !== FUSE_DISPATCH) {
      throw new UnfusableBarrierError(
        "SingleTripCoordinator",
        "A helper cannot dispatch a separate plan during capture or replay.",
      );
    }
    if (
      !this.connector.capabilities.supportsUnifiedFusePlan ||
      !this.connector.executeUnifiedPlan
    ) {
      throw new UnsupportedCapabilityError(
        this.connector.dialectName,
        "supportsUnifiedFusePlan",
      );
    }
    if (
      !this.connector.capabilities.supportsFlowExpressions &&
      usesFlowExpressions(plan)
    ) {
      throw new UnsupportedCapabilityError(
        this.connector.dialectName,
        "supportsFlowExpressions",
      );
    }
    const labels = [
      ...plan.guards.map((guard) => `guard:${guard.id}`),
      ...plan.steps.map((step) => step.label),
    ];
    const hasWrites = plan.steps.some((step) => step.kind === "write");
    if (hasWrites) {
      this.guardedReads.assertWriteAllowed();
    }
    const kind = hasWrites
      ? "mutation-plan"
      : plan.steps.length + plan.guards.length > 1
        ? "read-fused"
        : "read-single";
    this.budget.consume(kind, plan.guards.length + plan.steps.length, labels);

    const effectivePlan: UnifiedFusePlanSpec = {
      ...plan,
      ...(this.columnNameResolver && !plan.columnNameResolver
        ? { columnNameResolver: this.columnNameResolver }
        : {}),
      ...(this.optimizerOptions && !plan.optimizer
        ? { optimizer: this.optimizerOptions }
        : {}),
      ...(Object.keys(this.schemaMetadata).length > 0 && !plan.schemaMetadata
        ? { schemaMetadata: this.schemaMetadata }
        : {}),
    };

    return this.connector.executeUnifiedPlan(effectivePlan);
  }

  public withAdditionalBudget<TResult>(
    additionalTrips: number,
    reason: string,
    action: () => Promise<TResult>,
  ): Promise<TResult> {
    return this.budget.withAdditionalBudget(additionalTrips, reason, action);
  }

  public metrics(): SessionMetrics {
    return this.budget.snapshot(
      this.connector.dialectName,
      this.coalescer.totalCoalescedLookups,
    );
  }

  private async evaluateGuardsAndReads<TData>(
    mergedGuards: readonly MutationGuardSpec[],
    executeReads: () => Promise<TData>,
  ): Promise<GuardedReadOutcome<string, TData>> {
    const guardPromises = mergedGuards.map(async (guard) => {
      const passed = await this.enqueueRead<boolean>({
        label: `guard:${guard.name}`,
        payload: guard.query,
        resultMode: "array",
        decodeRows: (rows) => rows.length > 0,
      });
      return { name: guard.name, passed };
    });

    const [guardOutcomes, data] = await Promise.all([
      Promise.all(guardPromises),
      this.guardedReads.run(mergedGuards.length > 0, executeReads),
    ]);
    const failedGuards = guardOutcomes.filter((g) => !g.passed).map((g) => g.name);
    return failedGuards.length > 0 ? { ok: false, failedGuards } : { ok: true, data };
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
    queueMicrotask(this.runMicrotaskPhase);
  }

  private readonly runMicrotaskPhase = (): void => {
    if (this.coalescer.hasPending) {
      this.quietTicksRemaining = SingleTripCoordinator.QUIESCENCE_TICKS;
      this.coalescer.dispatchAll();
    } else if (this.quietTicksRemaining > 0) {
      this.quietTicksRemaining -= 1;
    } else {
      this.flushScheduled = false;
      this.pendingReads.flush(this.budget, (batch) =>
        executeOptimizedReadBatchFlush(
          batch,
          this.connector,
          this.budget,
          this.schemaMetadata,
          this.optimizerOptions,
        ),
      );
      return;
    }
    queueMicrotask(this.runMicrotaskPhase);
  };
}
