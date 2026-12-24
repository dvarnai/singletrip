export class UnsupportedCapabilityError extends Error {
  public readonly dialectName: string;
  public readonly capability: string;

  public constructor(dialectName: string, capability: string) {
    super(
      `Database connector "${dialectName}" does not support required capability "${capability}".`,
    );
    this.name = "UnsupportedCapabilityError";
    this.dialectName = dialectName;
    this.capability = capability;
  }
}
