import type ts from "typescript";
import type { DatabaseReceiver } from "../types/database-receiver.ts";

export interface ReceiverObject {
  readonly declaration:
    ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeLiteralNode;
  readonly bindings: ReadonlyMap<
    ts.TypeParameterDeclaration,
    ReceiverObject | DatabaseReceiver | undefined
  >;
}
