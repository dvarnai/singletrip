import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { SingleTripSession } from "../../../core/single-trip-session.ts";
import type { PgMutationStepFactory } from "../pg-mutation-step-factory.ts";

export type DrizzlePgSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
> = SingleTripSession<NodePgDatabase<TSchema>, PgMutationStepFactory>;
