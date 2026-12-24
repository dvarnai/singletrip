import type { FuseGuardAst } from "../types/fuse-guard-ast.ts";

export interface FuseRuntimeHelper {
  readonly isCapturing: boolean;
  requireBound<T>(value: T): T;
  registerGuard(hintName: string, buildAst: () => FuseGuardAst): void;
  memo<TValue>(slotKey: string, compute: () => TValue): TValue;
}
