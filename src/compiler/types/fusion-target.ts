import type ts from "typescript";

export type FusionTarget = {
  readonly fnNode:
    | ts.MethodDeclaration
    | ts.FunctionDeclaration
    | ts.FunctionExpression
    | ts.ArrowFunction;
  readonly body: ts.ConciseBody;
  readonly statements: readonly ts.Statement[];
  readonly useThis: boolean;
  readonly targetName: string;
  readonly maxStages: number;
};
