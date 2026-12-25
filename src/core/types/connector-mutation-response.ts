export type ConnectorMutationResponse = {
  readonly ok: boolean;
  readonly failedGuards: readonly string[];
  readonly snapshotRows?: readonly (readonly unknown[])[];
  readonly stepRows: Readonly<Record<string, readonly (readonly unknown[])[]>>;
};
