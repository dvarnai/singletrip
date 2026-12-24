export class UnfusableBarrierError extends Error {
  public readonly location: string;
  public readonly reason: string;

  public constructor(location: string, reason: string) {
    super(`Unfusable barrier at ${location}: ${reason}`);
    this.name = "UnfusableBarrierError";
    this.location = location;
    this.reason = reason;
  }
}
