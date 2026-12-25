import { normalizeQuerySource } from "./query-source.ts";
import type { MutationGuardSpec } from "./types/mutation-guard-spec.ts";
import type { QuerySource } from "./types/query-source.ts";

/** Verification belongs to the exact registration included in a dispatched
 * statement. A new guard, even one replacing the same name, stays pending. */
export class ContextGuards {
  private readonly registered = new Map<
    string,
    { source: QuerySource; verified: boolean }
  >();
  private readonly owners = new WeakMap<MutationGuardSpec, { verified: boolean }>();

  public add(name: string, source: QuerySource): void {
    if (!name.trim()) {
      throw new Error("Context guard name cannot be empty.");
    }
    this.registered.set(name, { source, verified: false });
  }

  public get hasPending(): boolean {
    for (const guard of this.registered.values()) {
      if (!guard.verified) {
        return true;
      }
    }
    return false;
  }

  public collect(explicit?: Readonly<Record<string, QuerySource>>): MutationGuardSpec[] {
    const specs: MutationGuardSpec[] = [];
    for (const [name, guard] of this.registered) {
      if (!guard.verified) {
        const spec = { name, query: normalizeQuerySource(guard.source) };
        this.owners.set(spec, guard);
        specs.push(spec);
      }
    }
    if (explicit) {
      for (const [name, source] of Object.entries(explicit)) {
        specs.push({ name, query: normalizeQuerySource(source) });
      }
    }
    return specs;
  }

  public markVerified(checked?: readonly MutationGuardSpec[]): void {
    if (!checked) {
      for (const guard of this.registered.values()) {
        guard.verified = true;
      }
      return;
    }
    for (const spec of checked) {
      const guard = this.owners.get(spec);
      if (guard) {
        guard.verified = true;
      }
    }
  }
}
