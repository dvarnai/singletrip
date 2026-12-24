import type { GuardCapableSession } from "../interfaces/guard-capable-session.ts";

export type ManagedSession<TSession extends GuardCapableSession> = {
  readonly session: TSession;
  readonly close?: () => void | Promise<void>;
};
