import type ts from "typescript";

export type InputBranch = {
  readonly condition: ts.Expression | undefined;
  readonly statement: ts.ReturnStatement;
  readonly query: boolean;
};
