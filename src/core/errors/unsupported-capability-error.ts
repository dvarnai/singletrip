import { capabilityGuidance } from "./query-error-guidance.ts";

export class UnsupportedCapabilityError extends Error {
  public readonly dialectName: string;
  public readonly capability: string;

  public get hint(): string {
    return capabilityGuidance(this.capability).hint;
  }

  public constructor(dialectName: string, capability: string) {
    super(
      `Database connector "${dialectName}" does not support required capability "${capability}". ` +
        capabilityGuidance(capability).hint,
    );
    this.name = "UnsupportedCapabilityError";
    this.dialectName = dialectName;
    this.capability = capability;
  }
}
