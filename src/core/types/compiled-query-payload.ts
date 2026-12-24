export type CompiledQueryPayload = {
  readonly sql: string;
  readonly params: readonly unknown[];
};
