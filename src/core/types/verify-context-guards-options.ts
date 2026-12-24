import type { GuardQueryDescriptor } from "../interfaces/guard-query-descriptor.ts";
import type { EagerGuardFollowUpBudget } from "./eager-guard-follow-up-budget.ts";

export type VerifyContextGuardsOptions<TData = undefined> = {
  readonly guards?: Readonly<Record<string, GuardQueryDescriptor>>;
  readonly load?: () => Promise<TData>;
  readonly followUpBudget?: EagerGuardFollowUpBudget;
  readonly retainGuardsForFollowUp?: boolean;
};
