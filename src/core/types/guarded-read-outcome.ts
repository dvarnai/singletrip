export type GuardedReadOutcome<TGuardName extends string, TData> =
  | {
      readonly ok: true;
      readonly data: TData;
    }
  | {
      readonly ok: false;
      readonly failedGuards: readonly TGuardName[];
    };
