import type { FuseGuardAst } from "../types/fuse-guard-ast.ts";

export interface FuseRuntimeHelper {
  readonly isCapturing: boolean;
  requireBound<T>(value: T): T;
  registerGuard(hintName: string, buildAst: () => FuseGuardAst): void;
  memo<TValue>(slotKey: string, compute: () => TValue): TValue;
  batchInputs<T>(input: readonly T[]): readonly T[];
  choose<T extends string | number | boolean>(condition: FuseGuardAst, yes: T, no: T): T;
  count(rows: unknown): number;
  arithmetic(operator: "+" | "-" | "*", left: unknown, right: unknown): number;
  branch<T, U>(
    condition: () => FuseGuardAst,
    decision: () => unknown,
    yes: () => PromiseLike<T>,
    no: () => PromiseLike<U>,
  ): Promise<T | U>;
}
