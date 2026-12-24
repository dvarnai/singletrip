export interface SingleTripVitePlugin {
  readonly name: string;
  readonly enforce: "pre";
  transform(
    code: string,
    id: string,
  ): { readonly code: string; readonly map: null } | null;
}
