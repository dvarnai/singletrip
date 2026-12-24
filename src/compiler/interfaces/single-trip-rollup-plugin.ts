export interface SingleTripRollupPlugin {
  readonly name: string;
  transform(
    code: string,
    id: string,
  ): { readonly code: string; readonly map: null } | null;
}
