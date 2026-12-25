import type { PendingReadEntry } from "./pending-read-entry.ts";

export type ScopedReadEntry = PendingReadEntry & {
  readonly scopes: readonly symbol[];
  readonly canJoinWrites: boolean;
};
