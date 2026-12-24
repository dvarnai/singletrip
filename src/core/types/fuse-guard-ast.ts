import type { CteColumnToken } from "./cte-column-token.ts";
import type { FuseComparisonOperator } from "./fuse-comparison-operator.ts";
import type { FuseOperand } from "./fuse-operand.ts";

export type FuseGuardAst =
  | { readonly kind: "exists"; readonly stepId: string }
  | { readonly kind: "notExists"; readonly stepId: string }
  | { readonly kind: "isNull"; readonly token: CteColumnToken }
  | { readonly kind: "isNotNull"; readonly token: CteColumnToken }
  | { readonly kind: "isTrue"; readonly token: CteColumnToken }
  | { readonly kind: "isNotTrue"; readonly token: CteColumnToken }
  | {
      readonly kind: "compare";
      readonly left: FuseOperand;
      readonly operator: FuseComparisonOperator;
      readonly right: FuseOperand;
    }
  | {
      readonly kind: "inList";
      readonly token: CteColumnToken;
      readonly values: readonly unknown[];
      readonly negated?: boolean;
    }
  | { readonly kind: "constant"; readonly value: boolean }
  | { readonly kind: "and"; readonly items: readonly FuseGuardAst[] }
  | { readonly kind: "or"; readonly items: readonly FuseGuardAst[] }
  | { readonly kind: "not"; readonly item: FuseGuardAst };
