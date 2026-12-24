export type AsyncMethod<
  TThis = unknown,
  TArgs extends readonly unknown[] = never[],
  TResult = unknown,
> = (this: TThis, ...args: TArgs) => Promise<TResult>;
