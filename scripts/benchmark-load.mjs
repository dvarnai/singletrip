import assert from "node:assert/strict";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { adaptNodePgPool } from "singletrip/pg";
import {
  checkPostBudget,
  PostDispatchBudgetExceeded,
  readContainerCpuMs,
  readOptions,
  runLoad,
} from "./benchmarks/load.mjs";
import { readCount, strategies } from "./benchmarks/read-strategies.mjs";

// Generate the same deterministic fixture on every connection. No application
// table, persistent object, extension or session affinity is required.
const sql = `SELECT n AS id, pg_catalog.lpad(n::text, 256, 'x') AS label
 FROM pg_catalog.generate_series($1::int, $2::int) AS data(n) ORDER BY n`;

async function compare(pool, container, options, poolSize) {
  const { target, rowsPerQuery, samples, warmups, concurrency } = options;
  const queries = Array.from({ length: readCount }, (_, index) => ({
    text: sql,
    values: [1 + index * rowsPerQuery, (index + 1) * rowsPerQuery],
  }));
  await Promise.all(Array.from({ length: poolSize }, () => pool.query("SELECT 1")));
  const driver = adaptNodePgPool(pool);
  const reference = await strategies[0].read(driver, queries);
  for (const result of reference) {
    assert.equal(result.length, rowsPerQuery);
  }
  const resultJsonBytes = Buffer.byteLength(JSON.stringify(reference));
  for (const strategy of strategies) {
    assert.deepEqual(await strategy.read(driver, queries), reference, strategy.name);
    if (warmups > 0) {
      await runLoad(pool, strategy, queries, warmups, concurrency);
    }

    const before = await readContainerCpuMs(container);
    const metrics = await runLoad(pool, strategy, queries, samples, concurrency);
    const after = await readContainerCpuMs(container);
    const containerCpuMs =
      before !== null && after !== null && after >= before
        ? Number((after - before).toFixed(3))
        : null;
    console.log(
      JSON.stringify({
        target,
        node: process.version,
        poolSize,
        concurrency,
        samples,
        warmups,
        rowsPerQuery,
        resultJsonBytes,
        containerCpuMs,
        ...metrics,
      }),
    );
    checkPostBudget(metrics, options.maxPostMs);
  }
}

async function benchmark(options) {
  const container =
    options.target === "docker"
      ? await new PostgreSqlContainer("postgres:16-alpine").start()
      : undefined;
  try {
    const connectionString =
      options.target === "remote"
        ? process.env.SINGLETRIP_BENCHMARK_URL
        : container.getConnectionUri();
    for (const poolSize of options.poolSizes) {
      const pool = new pg.Pool({
        connectionString,
        max: poolSize,
        idleTimeoutMillis: 0,
        connectionTimeoutMillis: 15000,
        query_timeout: 30000,
        application_name: "singletrip-read-benchmark",
      });
      let failed = false;
      pool.on("error", () => {
        failed = true;
      });
      try {
        await compare(pool, container, options, poolSize);
        assert.equal(failed, false, "An idle database connection was lost.");
      } finally {
        await pool.end();
      }
    }
  } finally {
    await container?.stop();
  }
}

let options;
try {
  options = readOptions(process.argv.slice(2), process.env);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
if (options) {
  try {
    await benchmark(options);
  } catch (error) {
    // A driver or URL parser error can contain remote connection details.
    console.error(
      error instanceof PostDispatchBudgetExceeded
        ? error.message
        : options.target === "remote"
          ? "Remote benchmark failed. Check connectivity, pool limits and result equivalence."
          : "Local benchmark failed. Check Docker access, pool limits and result equivalence.",
    );
    process.exitCode = 1;
  }
}
