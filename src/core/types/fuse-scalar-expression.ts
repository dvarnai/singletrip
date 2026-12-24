import type { CteColumnToken } from "./cte-column-token.ts";
import type { FuseGuardAst } from "./fuse-guard-ast.ts";

export type FuseScalarExpression =
  | { readonly kind: "count"; readonly stepId: string }
  | {
      readonly kind: "choice";
      readonly condition: FuseGuardAst;
      readonly yes: number | string | boolean;
      readonly no: number | string | boolean;
    }
  | {
      readonly kind: "arithmetic";
      readonly operator: "+" | "-" | "*";
      readonly left: FuseScalarExpression | CteColumnToken | number;
      readonly right: FuseScalarExpression | CteColumnToken | number;
    };
