export type MutationOutcome<TGuardName extends string, TResults> =
  | {
      readonly ok: true;
      readonly results: TResults;
    }
  | {
      readonly ok: false;
      readonly failedGuards: readonly TGuardName[];
    };
