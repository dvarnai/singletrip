import type { CteColumnToken } from "./cte-column-token.ts";

export type FuseOperand =
  | { readonly kind: "column"; readonly token: CteColumnToken }
  | { readonly kind: "value"; readonly value: unknown };
