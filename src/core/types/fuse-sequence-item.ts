export type FuseSequenceItem =
  | { readonly type: "step"; readonly id: string }
  | { readonly type: "guard"; readonly id: string };
