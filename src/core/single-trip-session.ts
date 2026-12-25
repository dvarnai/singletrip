import { attachCoordinatorSymbol } from "./coordinator-symbol.ts";
import { unwrapGuardedOutcome } from "./guard-outcomes.ts";
import type { CoalescingSessionLike } from "./interfaces/coalescing-session-like.ts";
import type { GuardCapableSession } from "./interfaces/guard-capable-session.ts";
import type { MutationStepDescriptor } from "./interfaces/mutation-step-descriptor.ts";
import type { SchemaMetadataProvider } from "./interfaces/schema-metadata-provider.ts";
import type { SingleTripCoordinator } from "./single-trip-coordinator.ts";
import type { CoalescedBatchLoader } from "./types/coalesced-batch-loader.ts";
import type { ExecutionPlan } from "./types/execution-plan.ts";
import type { GuardedReadOutcome } from "./types/guarded-read-outcome.ts";
import type { InferredStepResults } from "./types/inferred-step-results.ts";
import type { MutationOutcome } from "./types/mutation-outcome.ts";
import type { MutationPlanInput } from "./types/mutation-plan-input.ts";
import type { QuerySource } from "./types/query-source.ts";
import type { SessionMetrics } from "./types/session-metrics.ts";
import type { TableOptimizerMetadata } from "./types/table-optimizer-metadata.ts";
import type { VerifyContextGuardsOptions } from "./types/verify-context-guards-options.ts";

/** Request-scoped session. Start with db, then add guard and plan APIs as needed. */
export class SingleTripSession<TDbClient = unknown, TMutationBuilder = unknown>
  implements GuardCapableSession, CoalescingSessionLike
{
  /** Ordinary queries use the configured driver or ORM directly. @category Queries */
  public readonly db: TDbClient;
  /** Build named writes for mutate(). @category Explicit plans */
  public readonly step: TMutationBuilder;
  /** Scheduling internals for adapters and connectors. @category Advanced */
  public readonly coordinator: SingleTripCoordinator;

  public constructor(options: {
    readonly db: TDbClient;
    readonly step: TMutationBuilder;
    readonly coordinator: SingleTripCoordinator;
  }) {
    this.db = options.db;
    this.step = options.step;
    this.coordinator = options.coordinator;
    attachCoordinatorSymbol(this, options.coordinator);
    if (typeof options.db === "object" && options.db !== null) {
      attachCoordinatorSymbol(options.db, options.coordinator);
    }
  }

  /** Supply trusted optimizer metadata. @category Advanced */
  public registerSchema(
    source: Readonly<Record<string, TableOptimizerMetadata>> | SchemaMetadataProvider,
  ): void {
    this.coordinator.registerSchemaMetadata(source);
  }

  /** Register a pending request check without dispatching SQL. @category Guards */
  public addContextGuard(name: string, guard: QuerySource): void {
    this.coordinator.addContextGuard(name, guard);
  }

  /** Verify eagerly before an external effect and inspect the outcome. @category Guards */
  public verifyContextGuards<TData = undefined>(
    options?: VerifyContextGuardsOptions<TData>,
  ): Promise<GuardedReadOutcome<string, TData>> {
    return this.coordinator.verifyContextGuards(options);
  }

  /** Share one loader across keys in the same bucket and scope. @category Queries */
  public coalesce<TKey, TValue>(
    bucketKey: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null> {
    return this.coordinator.coalesce(bucketKey, key, loader);
  }

  /** Return guard failures as data. The load callback runs concurrently. @category Explicit plans */
  public readWithGuards<TData>(
    guards: Readonly<Record<string, QuerySource>>,
    executeReads: () => Promise<TData>,
  ): Promise<GuardedReadOutcome<string, TData>> {
    return this.coordinator.readWithGuards(guards, executeReads);
  }

  /** Run named atomic writes subject to their SQL preconditions. @category Explicit plans */
  public mutate<
    TGuards extends Readonly<Record<string, QuerySource>> = Readonly<
      Record<string, QuerySource>
    >,
    TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>> = Readonly<
      Record<string, MutationStepDescriptor<unknown>>
    >,
  >(
    plan: MutationPlanInput<TGuards, TSteps>,
  ): Promise<MutationOutcome<string, InferredStepResults<TSteps>>> {
    return this.coordinator.mutate(plan);
  }

  /** Allow a necessary follow-up in this callback only. @category Advanced */
  public withAdditionalBudget<TResult>(
    additionalTrips: number,
    reason: string,
    action: () => Promise<TResult>,
  ): Promise<TResult> {
    return this.coordinator.withAdditionalBudget(additionalTrips, reason, action);
  }

  /** Throw on denied outcomes. @category Explicit plans */
  public unwrap<TGuardName extends string, TData>(
    outcome: GuardedReadOutcome<TGuardName, TData>,
  ): TData;
  public unwrap<TGuardName extends string, TResults>(
    outcome: MutationOutcome<TGuardName, TResults>,
  ): TResults;
  public unwrap<TGuardName extends string, TData, TResults>(
    outcome:
      GuardedReadOutcome<TGuardName, TData> | MutationOutcome<TGuardName, TResults>,
  ): TData | TResults {
    if ("results" in outcome) {
      return unwrapGuardedOutcome(outcome);
    }
    return unwrapGuardedOutcome(outcome);
  }

  /** Inspect scheduling decisions so far without running or replaying a query. @category Diagnostics */
  public inspectPlan(): ExecutionPlan {
    return this.coordinator.inspectPlan();
  }

  /** Return budget and statement counters. @category Diagnostics */
  public metrics(): SessionMetrics {
    return this.coordinator.metrics();
  }
}
