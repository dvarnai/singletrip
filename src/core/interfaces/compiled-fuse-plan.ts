import type { FuseRuntimeHelper } from "./fuse-runtime-helper.ts";

export interface CompiledFusePlan<TArgs extends readonly unknown[], TResult> {
  readonly marker?: string;
  readonly targetName: string;
  readonly sourceLocation?: string;
  readonly maxStages?: number;
  readonly hasWrites: boolean;
  execute(thisArg: unknown, args: TArgs, helper: FuseRuntimeHelper): Promise<TResult>;
}
