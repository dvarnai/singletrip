import type { EagerGuardFollowUpBudget } from "./eager-guard-follow-up-budget.ts";
import type { QuerySource } from "./query-source.ts";

export type VerifyContextGuardsOptions<TData = undefined> = {
  readonly guards?: Readonly<Record<string, QuerySource>>;
  readonly load?: () => Promise<TData>;
  readonly followUpBudget?: EagerGuardFollowUpBudget;
  readonly retainGuardsForFollowUp?: boolean;
};
