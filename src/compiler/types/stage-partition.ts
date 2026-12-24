import type ts from "typescript";

export type StagePartition =
  | {
      readonly kind: "fused-stage";
      readonly statements: readonly ts.Statement[];
      readonly hasWrites: boolean;
      readonly stageIndex: number;
    }
  | {
      readonly kind: "barrier-segment";
      readonly reason: "external" | "before-write" | "after-write" | "local";
      readonly statements: readonly ts.Statement[];
    };
