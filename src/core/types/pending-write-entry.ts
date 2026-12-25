import type { MutationStepSpec } from "./mutation-step-spec.ts";

export type PendingWriteEntry = {
  readonly step: MutationStepSpec | Error;
  readonly scopes: readonly symbol[];
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
};
