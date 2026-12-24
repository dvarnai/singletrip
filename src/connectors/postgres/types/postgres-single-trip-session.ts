import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { SingleTripSession } from "../../../core/single-trip-session.ts";
import type { PgMutationStepFactory } from "../pg-mutation-step-factory.ts";

export type PostgresSingleTripSession<
  TSchema extends Record<string, unknown> = Record<string, never>,
> = SingleTripSession<PgDatabase<PgQueryResultHKT, TSchema>, PgMutationStepFactory>;
