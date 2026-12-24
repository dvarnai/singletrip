export class InteractiveTransactionForbiddenError extends Error {
  public constructor() {
    super(
      "Interactive transactions (db.transaction) require 3+ sequential database round trips and hold locks across network hops. " +
        "Use session.mutate({ guards, steps }) to execute preconditions and multi-step writes atomically in 1 round trip.",
    );
    this.name = "InteractiveTransactionForbiddenError";
  }
}
