import type { QueryWrapperValue } from "./query-wrapper-value.ts";

export type InferredQueryMethod = {
  readonly operation: "read" | "write";
  readonly result: QueryWrapperValue;
  readonly items?: readonly QueryWrapperValue[];
};
