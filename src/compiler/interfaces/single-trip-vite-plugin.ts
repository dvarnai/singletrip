import type { SourceMapV3 } from "../types/source-map-v3.ts";

export interface SingleTripVitePlugin {
  readonly name: string;
  readonly enforce: "pre";
  transform(
    code: string,
    id: string,
  ): { readonly code: string; readonly map: SourceMapV3 | null } | null;
}
