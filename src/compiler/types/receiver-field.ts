import type ts from "typescript";
import type { ReceiverObject } from "../interfaces/receiver-object.ts";

export type ReceiverField = {
  readonly declaration: ts.Declaration | ts.TypeNode;
  readonly bindings: ReceiverObject["bindings"];
};
