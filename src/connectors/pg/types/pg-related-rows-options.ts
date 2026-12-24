import type { PgRowSource } from "./pg-row-source.ts";

export type PgRelatedRowsOptions = {
  readonly parent: PgRowSource;
  readonly child: PgRowSource & { readonly parentKey: string };
  /** Between 1 and 1000, inclusive. */
  readonly limitPerParent: number;
} & (
  | { readonly parentKeys: readonly unknown[]; readonly where?: never }
  | {
      readonly where: { readonly column: string; readonly value: unknown };
      readonly parentKeys?: never;
    }
);
