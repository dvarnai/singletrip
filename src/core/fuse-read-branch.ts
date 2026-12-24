import { UnfusableBarrierError } from "./errors/unfusable-barrier-error.ts";
import { isPlainBranchRead } from "./sql-intent.ts";
import type { FuseGuardAst } from "./types/fuse-guard-ast.ts";
import type { FuseStepEntry } from "./types/fuse-step-entry.ts";
import type { UnifiedFusePlanSpec } from "./types/unified-fuse-plan-spec.ts";

function unsupported(reason: string): never {
  throw new UnfusableBarrierError("conditional read", reason);
}

// The compiler admits a single terminal pair. Reserve one distinct replay
// entry per arm even if their payloads match each other or an earlier read.
export class FuseReadBranch {
  public plan: UnifiedFusePlanSpec["readBranch"];
  public capturing = false;
  private readonly steps: readonly FuseStepEntry[];
  private readonly replay: () => { readonly nextId?: string | undefined; skip(): void };
  private selectedReadId: string | undefined;
  private replaying = false;

  public constructor(
    steps: readonly FuseStepEntry[],
    replay: () => { readonly nextId?: string | undefined; skip(): void },
  ) {
    this.steps = steps;
    this.replay = replay;
  }

  public assertAllowed(read = false): void {
    if (this.plan || (!read && this.capturing)) {
      unsupported("A conditional read must be the final operation in the plan.");
    }
  }

  public beginReplay(selectedReadId: string | undefined): void {
    this.selectedReadId = selectedReadId;
    this.replaying = true;
  }

  private async arm<T>(read: () => PromiseLike<T>) {
    const index = this.steps.length;
    const value = await read();
    const step = this.steps[index];
    if (
      !step ||
      this.steps.length !== index + 1 ||
      step.kind !== "read" ||
      !isPlainBranchRead(step.payload.sql)
    ) {
      return unsupported("Each arm must contain one plain, nonlocking SELECT.");
    }
    return { value, id: step.id };
  }

  public async run<T, U>(
    condition: () => FuseGuardAst,
    decision: () => unknown,
    yes: () => PromiseLike<T>,
    no: () => PromiseLike<U>,
  ): Promise<T | U> {
    if (this.replaying) {
      const selected = Boolean(decision());
      const replay = this.replay();
      if (
        !this.plan ||
        replay.nextId !== this.plan.whenTrue ||
        this.selectedReadId !== (selected ? this.plan.whenTrue : this.plan.whenFalse)
      ) {
        return unsupported("Database and replay disagree on which read to return.");
      }
      if (!selected) {
        replay.skip();
        return no();
      }
      const value = await yes();
      replay.skip();
      return value;
    }
    this.assertAllowed();
    this.capturing = true;
    try {
      const predicate = condition();
      const first = await this.arm(yes);
      const second = await this.arm(no);
      this.plan = { condition: predicate, whenTrue: first.id, whenFalse: second.id };
      return first.value;
    } finally {
      this.capturing = false;
    }
  }
}
