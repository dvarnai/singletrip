import type pg from "pg";
import { adaptNodePgPool } from "../../src/connectors/pg/index.ts";
import type { PgDriverClient, PgQueryConfig } from "../../src/connectors/pg/index.ts";

/** Counts actual pg dispatches independently of the session's own metrics. */
export class RecordingPgClient implements PgDriverClient {
  public readonly queries: {
    readonly text: string;
    readonly values: readonly unknown[];
  }[] = [];
  private readonly driver: PgDriverClient;

  public constructor(pool: pg.Pool) {
    this.driver = adaptNodePgPool(pool);
  }

  public get executedSql(): readonly string[] {
    return this.queries.map((query) => query.text);
  }

  public reset(): void {
    this.queries.length = 0;
  }

  public query(config: PgQueryConfig) {
    this.queries.push({ text: config.text, values: config.values ?? [] });
    return this.driver.query(config);
  }
}
