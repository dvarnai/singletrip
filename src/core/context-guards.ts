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

  private invalidations = 0;
  private registrations = 0;

  public get pendingVersion(): number {
    return this.invalidations;
  }

  public add(name: string, source: QuerySource): void {
    if (!name.trim()) {
      throw new Error("Context guard name cannot be empty.");
    }
    if (this.registered.get(name)?.verified === false) {
      this.invalidations++;
    }
    this.registrations++;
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

  public isPendingCheck(check: MutationGuardSpec): boolean {
    const owner = this.owners.get(check);
    return !!owner && !owner.verified && owner === this.registered.get(check.name);
  }

  public collect(
    explicit?: Readonly<Record<string, QuerySource>>,
    checked?: ReadonlyMap<string, MutationGuardSpec>,
  ): MutationGuardSpec[] {
    const specs: MutationGuardSpec[] = [];
    for (const [name, guard] of this.registered) {
      if (!guard.verified) {
        const spec = checked?.get(name) ?? {
          name,
          query: normalizeQuerySource(guard.source),
        };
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

  /** Include late additions, but never silently drop a check that was
   * pending when a caller queued work. */
  public assertCurrent(version: number | undefined): void {
    if (version !== this.invalidations) {
      throw new Error(
        "Context guards changed while queries were queued. Register them before starting work.",
      );
    }
  }

  public collectForBatch(
    version: number | undefined,
    checked?: ReadonlyMap<string, MutationGuardSpec>,
  ): readonly MutationGuardSpec[] {
    this.assertCurrent(version);
    const registrations = this.registrations;
    const guards = this.collect(undefined, checked);
    this.assertCurrent(version);
    if (registrations !== this.registrations) {
      throw new Error(
        "Context guards changed while preparing queries. Register them before starting work.",
      );
    }
    return guards;
  }

  public markVerified(checked?: readonly MutationGuardSpec[]): void {
    if (!checked) {
      for (const guard of this.registered.values()) {
        if (!guard.verified) {
          this.invalidations++;
        }
        guard.verified = true;
      }
      return;
    }
    for (const spec of checked) {
      const guard = this.owners.get(spec);
      if (guard && !guard.verified && guard === this.registered.get(spec.name)) {
        this.invalidations++;
        guard.verified = true;
      }
    }
  }
}
