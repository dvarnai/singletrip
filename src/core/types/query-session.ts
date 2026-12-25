import type { CoalescingSessionLike } from "../interfaces/coalescing-session-like.ts";

/** Minimal repository surface. Pass the original request session directly. */
export type QuerySession<
  TSession extends CoalescingSessionLike & { readonly db: unknown },
> = Pick<TSession, "db" | "coalesce">;
