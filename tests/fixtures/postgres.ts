import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";

/** Register one disposable database per suite. Setup SQL bypasses query recording. */
export function usePostgres(...ddl: string[]) {
  let container: StartedPostgreSqlContainer | undefined;
  let pool: pg.Pool | undefined;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 4 });
    pool.on("error", () => undefined);
    for (const statement of ddl) {
      await pool.query(statement);
    }
  });

  afterAll(async () => {
    try {
      await pool?.end();
    } finally {
      await container?.stop();
    }
  });

  return {
    requirePool: (): pg.Pool => {
      if (!pool) {
        throw new Error("PostgreSQL test pool was not initialized.");
      }
      return pool;
    },
    requireContainer: (): StartedPostgreSqlContainer => {
      if (!container) {
        throw new Error("PostgreSQL test container was not initialized.");
      }
      return container;
    },
  };
}
