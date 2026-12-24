import type { ReceiverObject } from "../interfaces/receiver-object.ts";
import type { DatabaseReceiver } from "./database-receiver.ts";

export type ReceiverOrigin = DatabaseReceiver | ReceiverObject;
