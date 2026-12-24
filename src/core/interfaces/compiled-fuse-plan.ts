import type { FuseRuntimeHelper } from "./fuse-runtime-helper.ts";

export interface CompiledFusePlan<TArgs extends readonly unknown[], TResult> {
  readonly marker?: string;
  readonly targetName: string;
  readonly sourceLocation?: string;
  readonly maxStages?: number;
  readonly stageAllowance?: {
    readonly additionalTrips: number;
    readonly reason: string;
  };
  readonly hasWrites: boolean;
  readonly hasReplayOnlyGuard?: boolean;
  readonly concreteInputIndices?: readonly number[];
  execute(thisArg: unknown, args: TArgs, helper: FuseRuntimeHelper): Promise<TResult>;
}
