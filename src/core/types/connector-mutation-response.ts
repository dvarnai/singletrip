export type ConnectorMutationResponse = {
  readonly ok: boolean;
  readonly failedGuards: readonly string[];
  readonly stepRows: Readonly<Record<string, readonly (readonly unknown[])[]>>;
};
