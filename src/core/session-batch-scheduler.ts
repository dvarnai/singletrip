import type { KeyCoalescer } from "./key-coalescer.ts";

/** Share one quiet period across driver calls, ORM checkouts and deferred loaders. */
export class SessionBatchScheduler {
  private static readonly QUIESCENCE_TICKS = 8;
  private scheduled = false;
  private quietTicksRemaining = 0;
  private readonly coalescer: KeyCoalescer;
  private readonly flush: () => void;

  public constructor(coalescer: KeyCoalescer, flush: () => void) {
    this.coalescer = coalescer;
    this.flush = flush;
  }

  public beginClientLease(): () => void {
    // A checkout may itself await a pending query. It extends the bounded
    // batch window without blocking dispatch until release.
    this.quietTicksRemaining = SessionBatchScheduler.QUIESCENCE_TICKS;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.quietTicksRemaining = SessionBatchScheduler.QUIESCENCE_TICKS;
      }
    };
  }

  public readonly schedule = (): void => {
    this.quietTicksRemaining = SessionBatchScheduler.QUIESCENCE_TICKS;
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(this.runMicrotaskPhase);
    }
  };

  private readonly runMicrotaskPhase = (): void => {
    if (this.coalescer.hasPending) {
      this.quietTicksRemaining = SessionBatchScheduler.QUIESCENCE_TICKS;
      this.coalescer.dispatchAll();
    } else if (this.quietTicksRemaining > 0) {
      this.quietTicksRemaining -= 1;
    } else {
      this.scheduled = false;
      this.flush();
      return;
    }
    queueMicrotask(this.runMicrotaskPhase);
  };
}
