import type { GuardHttpResolution } from "./guard-http-resolution.ts";

export type GuardFailureMapper = (failedGuards: readonly string[]) => GuardHttpResolution;
