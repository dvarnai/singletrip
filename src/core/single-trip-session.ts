import { unwrapGuardedOutcome } from "./guard-outcomes.ts";
import type { GuardCapableSession } from "./interfaces/guard-capable-session.ts";
import type { GuardQueryDescriptor } from "./interfaces/guard-query-descriptor.ts";
import type { MutationStepDescriptor } from "./interfaces/mutation-step-descriptor.ts";
import type { SingleTripCoordinator } from "./single-trip-coordinator.ts";
import type { CoalescedBatchLoader } from "./types/coalesced-batch-loader.ts";
import type { GuardedReadOutcome } from "./types/guarded-read-outcome.ts";
import type { InferredStepResults } from "./types/inferred-step-results.ts";
import type { MutationOutcome } from "./types/mutation-outcome.ts";
import type { MutationPlanInput } from "./types/mutation-plan-input.ts";
import type { SessionMetrics } from "./types/session-metrics.ts";
import type { VerifyContextGuardsOptions } from "./types/verify-context-guards-options.ts";

export class SingleTripSession<
  TDrizzleDb = unknown,
  TMutationBuilder = unknown,
> implements GuardCapableSession {
  public readonly db: TDrizzleDb;
  public readonly step: TMutationBuilder;
  private readonly coordinator: SingleTripCoordinator;

  public constructor(options: {
    readonly db: TDrizzleDb;
    readonly step: TMutationBuilder;
    readonly coordinator: SingleTripCoordinator;
  }) {
    this.db = options.db;
    this.step = options.step;
    this.coordinator = options.coordinator;
  }

  public addContextGuard(name: string, guard: GuardQueryDescriptor): void {
    this.coordinator.addContextGuard(name, guard);
  }

  public verifyContextGuards<TData = undefined>(
    options?: VerifyContextGuardsOptions<TData>,
  ): Promise<GuardedReadOutcome<string, TData>> {
    return this.coordinator.verifyContextGuards(options);
  }

  public coalesce<TKey, TValue>(
    bucketKey: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null> {
    return this.coordinator.coalesce(bucketKey, key, loader);
  }

  public readWithGuards<TData>(
    guards: Readonly<Record<string, GuardQueryDescriptor>>,
    executeReads: () => Promise<TData>,
  ): Promise<GuardedReadOutcome<string, TData>> {
    return this.coordinator.readWithGuards(guards, executeReads);
  }

  public mutate<
    TGuards extends Readonly<Record<string, GuardQueryDescriptor>> = Readonly<
      Record<string, GuardQueryDescriptor>
    >,
    TSteps extends Readonly<Record<string, MutationStepDescriptor<unknown>>> = Readonly<
      Record<string, MutationStepDescriptor<unknown>>
    >,
  >(
    plan: MutationPlanInput<TGuards, TSteps>,
  ): Promise<MutationOutcome<string, InferredStepResults<TSteps>>> {
    return this.coordinator.mutate(plan);
  }

  public withAdditionalBudget<TResult>(
    additionalTrips: number,
    reason: string,
    action: () => Promise<TResult>,
  ): Promise<TResult> {
    return this.coordinator.withAdditionalBudget(additionalTrips, reason, action);
  }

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

  public metrics(): SessionMetrics {
    return this.coordinator.metrics();
  }
}
