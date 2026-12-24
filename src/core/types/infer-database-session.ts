export type InferDatabaseSession<TFactory> = TFactory extends (
  ...args: readonly never[]
) => infer TSession
  ? Awaited<TSession>
  : never;
