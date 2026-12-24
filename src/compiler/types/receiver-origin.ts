import type ts from "typescript";
import type { DatabaseReceiver } from "./database-receiver.ts";

export type ReceiverOrigin =
  DatabaseReceiver | ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeLiteralNode;
