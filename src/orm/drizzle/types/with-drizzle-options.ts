import type { Casing } from "drizzle-orm";

export type WithDrizzleOptions<
  TSchema extends Record<string, unknown> = Record<string, never>,
> = {
  readonly schema?: TSchema;
  readonly casing?: Casing;
};
