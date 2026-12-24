export type IttyInvocation<TRequest extends object, TEnv, TCtx> = {
  readonly request: TRequest;
  readonly env: TEnv;
  readonly ctx: TCtx;
};
