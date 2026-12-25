import { getBudgetScopes, runWithBudgetScope } from "./ambient-fuse-storage.ts";

/** Read guards and the load callback execute concurrently. A write inside
 * the callback could commit before the guard result is available. */
export class GuardedReadScope {
  // Use the same context as the budget so deferred coalescer loaders inherit
  // their caller's restriction. This symbol never grants a trip.
  private readonly marker = Symbol("guarded read");

  public run<T>(guarded: boolean, load: () => Promise<T>): Promise<T> {
    return guarded ? runWithBudgetScope(this.marker, load) : load();
  }

  public get isActive(): boolean {
    return getBudgetScopes().includes(this.marker);
  }

  public assertWriteAllowed(): void {
    if (this.isActive) {
      throw new Error(
        "Writes cannot run in a guarded read callback. Use session.mutate with explicit guards instead.",
      );
    }
  }
}
