import type ts from "typescript";

export type StagePartition =
  | {
      readonly kind: "fused-stage";
      readonly statements: readonly ts.Statement[];
      readonly hasWrites: boolean;
      readonly stageIndex: number;
      readonly dbVariables: ReadonlySet<string>;
    }
  | {
      readonly kind: "barrier-segment";
      readonly statements: readonly ts.Statement[];
    };
