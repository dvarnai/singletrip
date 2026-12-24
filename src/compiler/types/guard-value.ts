import type ts from "typescript";

export type GuardValue =
  | { readonly kind: "concrete" | "opaque" | "row" | "column" | "unsafe" }
  | { readonly kind: "batch"; readonly items: readonly GuardValue[] }
  | { readonly kind: "predicate"; readonly expression: ts.Expression }
  | { readonly kind: "count"; readonly rows: string }
  | { readonly kind: "result" | "rows" | "set"; readonly name?: string };
