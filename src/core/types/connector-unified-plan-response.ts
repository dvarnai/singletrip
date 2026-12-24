export type ConnectorUnifiedPlanResponse = {
  readonly ok: boolean;
  readonly failedGuards: readonly string[];
  readonly stepRows: Readonly<Record<string, readonly unknown[]>>;
  readonly selectedReadId?: string;
};
