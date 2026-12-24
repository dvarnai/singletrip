export type RoundTripRecord = {
  readonly index: number;
  readonly kind: "read-single" | "read-fused" | "mutation-plan";
  readonly statementCount: number;
  readonly labels: readonly string[];
  readonly allowanceReason?: string;
};
