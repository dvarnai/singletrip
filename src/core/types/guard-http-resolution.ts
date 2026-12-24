export type GuardHttpResolution = {
  readonly status: number;
  readonly code: string;
  readonly failedGuards: readonly string[];
};
