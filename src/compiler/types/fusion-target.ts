import type ts from "typescript";

export type FusionTarget = {
  readonly fnNode:
    | ts.MethodDeclaration
    | ts.FunctionDeclaration
    | ts.FunctionExpression
    | ts.ArrowFunction;
  readonly body: ts.Block;
  readonly targetName: string;
  readonly maxStages: number;
  readonly skipFirstDirectiveStmt: boolean;
};
