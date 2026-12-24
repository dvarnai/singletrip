import type { CompiledQueryPayload } from "./compiled-query-payload.ts";
import type { FuseGuardAst } from "./fuse-guard-ast.ts";

export type FuseGuardEntry = {
  readonly id: string;
  readonly ast?: FuseGuardAst;
  readonly rawQuery?: CompiledQueryPayload;
};
