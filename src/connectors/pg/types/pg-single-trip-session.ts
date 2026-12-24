import type { SingleTripSession } from "../../../core/single-trip-session.ts";
import type { PgRawStepFactory } from "../pg-raw-step-factory.ts";
import type { SingleTripPgClient } from "../single-trip-pg-client.ts";

export type PgSingleTripSession = SingleTripSession<SingleTripPgClient, PgRawStepFactory>;
