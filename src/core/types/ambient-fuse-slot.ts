import type { FuseInterceptor } from "../interfaces/fuse-interceptor.ts";

export type AmbientFuseSlot = {
  readonly active: boolean;
  readonly bindCoordinator: (coordinator: unknown) => FuseInterceptor | undefined;
};
