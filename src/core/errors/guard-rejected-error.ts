import { guardRejected } from "./query-error-guidance.ts";

export class GuardRejectedError extends Error {
  public readonly failedGuards: readonly string[];
  public readonly status: number;
  public readonly code: string;

  public get hint(): string {
    return guardRejected.hint;
  }

  public constructor(failedGuards: readonly string[]) {
    const isUnauthenticated = failedGuards.some(
      (name) =>
        name === "unauthenticated" ||
        name.startsWith("auth:session") ||
        name.startsWith("auth:token") ||
        name.startsWith("auth:unauthenticated"),
    );
    const isForbidden =
      !isUnauthenticated &&
      failedGuards.some(
        (name) =>
          name.startsWith("auth:") ||
          name.startsWith("role:") ||
          name.startsWith("permission:"),
      );

    super(`Database guard check rejected request: [${failedGuards.join(", ")}].`);
    this.name = "GuardRejectedError";
    this.failedGuards = failedGuards;
    this.status = isUnauthenticated ? 401 : isForbidden ? 403 : 409;
    this.code = isUnauthenticated
      ? "unauthorized"
      : isForbidden
        ? "forbidden"
        : "precondition_failed";
  }
}
