import type { FuseInterceptor } from "../interfaces/fuse-interceptor.ts";

export type AmbientFuseSlot = {
  readonly bindCoordinator: (coordinator: unknown) => FuseInterceptor | undefined;
};
