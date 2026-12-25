import { barrierGuidance } from "./query-error-guidance.ts";

export class UnfusableBarrierError extends Error {
  public readonly location: string;
  public readonly reason: string;

  public get hint(): string {
    return barrierGuidance(this.reason).hint;
  }

  public constructor(location: string, reason: string) {
    super(`Unfusable barrier at ${location}: ${reason}`);
    this.name = "UnfusableBarrierError";
    this.location = location;
    this.reason = reason;
  }
}
