// Only row collections produced by a recognized query can supply a first row
// or a symbolic set. A general array (including a parameter list) cannot.
export type QueryWrapperValue =
  | "input"
  | "array"
  | "result"
  | "rows"
  | "row"
  | "column"
  | "set"
  | "projection"
  | "opaque";
