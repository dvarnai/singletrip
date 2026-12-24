export interface IttyRouterLike<
  TRequest extends object = Request,
  TEnv = unknown,
  TCtx = unknown,
> {
  fetch(request: TRequest, env: TEnv, ctx: TCtx): Promise<unknown>;
}
