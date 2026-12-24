import type { SourceMapV3 } from "../types/source-map-v3.ts";

export interface SingleTripRollupPlugin {
  readonly name: string;
  transform(
    code: string,
    id: string,
  ): { readonly code: string; readonly map: SourceMapV3 | null } | null;
}
