import type { GuardCapableSession } from "../../../core/interfaces/guard-capable-session.ts";

export type ExpressManagedSession<TSession extends GuardCapableSession> = {
  readonly session: TSession;
  readonly close?: () => void | Promise<void>;
};
