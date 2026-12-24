import type pg from "pg";
import { expect } from "vitest";
import {
  adaptNodePgPool,
  createPgSession,
  introspectPgSchemaMetadata,
} from "../../src/connectors/pg/index.ts";
import type {
  PgDriverClient,
  PgSingleTripSession,
} from "../../src/connectors/pg/index.ts";
import type { BatchOptimizerOptions } from "../../src/index.ts";
import { RecordingPgClient } from "./recording-pg-client.ts";

/** Compare a single rewrite with both ordinary pg and a batch with all rewrites off. */
export async function compareOptimizerPass(
  pool: pg.Pool,
  options: {
    readonly pass: keyof BatchOptimizerOptions;
    readonly ordinaryCalls: number;
    readonly ordinary: (client: PgDriverClient) => Promise<unknown>;
    readonly batched: (session: PgSingleTripSession) => Promise<unknown>;
    readonly reset: () => Promise<void>;
    readonly snapshot: () => Promise<unknown>;
  },
) {
  const schemaMetadata = await introspectPgSchemaMetadata(adaptNodePgPool(pool));
  const reference = new RecordingPgClient(pool);
  await options.reset();
  const expected = await options.ordinary(reference);
  expect(reference.queries).toHaveLength(options.ordinaryCalls);
  const expectedState = await options.snapshot();

  async function run(enabled: boolean) {
    await options.reset();
    const client = new RecordingPgClient(pool);
    const optimizer = {
      deduplicateExactReads: false,
      reusePkReadsForGuards: false,
      coalescePkPointLookups: false,
      propagateCompositeKeyPredicates: false,
      [options.pass]: enabled,
    } satisfies Required<BatchOptimizerOptions>;
    const session = createPgSession({
      client,
      sessionOptions: { optimizer, schemaMetadata },
    });
    const actual = await options.batched(session);
    const context = `${options.pass} enabled=${String(enabled)}`;
    expect(client.queries, context).toHaveLength(1);
    expect(session.metrics().roundTripsUsed, context).toBe(1);
    expect(actual, context).toStrictEqual(expected);
    expect(await options.snapshot(), context).toStrictEqual(expectedState);
    return { sql: client.queries[0]?.text ?? "", metrics: session.metrics() };
  }

  return { disabled: await run(false), enabled: await run(true) };
}
