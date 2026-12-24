import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { adaptNodePgPool, createPgSession } from "singletrip/pg";

const sizes = [1, 500];
const samples = 24;
const warmups = 4;
const readCount = 3;
const sql = "SELECT id, label FROM items WHERE id BETWEEN $1 AND $2 ORDER BY id";

function readDelays() {
  const { values } = parseArgs({ options: { "delay-ms": { type: "string" } } });
  const delay = values["delay-ms"];
  if (delay === undefined) {
    return [0, 35];
  }
  if (!/^\d+$/u.test(delay) || Number(delay) > 2_147_483_647) {
    throw new Error("--delay-ms must be an integer between 0 and 2147483647.");
  }
  return [Number(delay)];
}

async function parallelReads(client, queries) {
  const results = await Promise.all(queries.map((query) => client.query(query)));
  return results.map((result) => result.rows);
}

const strategies = [
  {
    name: "sequential pg",
    dispatches: readCount,
    async read(client, queries) {
      const rows = [];
      for (const query of queries) {
        rows.push((await client.query(query)).rows);
      }
      return rows;
    },
  },
  { name: "parallel pg", dispatches: readCount, read: parallelReads },
  {
    name: "singletrip",
    dispatches: 1,
    read: (client, queries) => parallelReads(createPgSession({ client }).db, queries),
  },
  {
    name: "manual pg",
    dispatches: 1,
    async read(client, queries) {
      // These ranges are adjacent and the fixture has no gaps. A hand-written
      // query can fetch them all at once and split the ordered result locally.
      const last = queries.at(-1).values[1];
      const { rows } = await client.query({ text: sql, values: [1, last] });
      return queries.map(({ values: [start, end] }) => rows.slice(start - 1, end));
    },
  },
];

async function measure(driver, strategy, queries, delayMs) {
  let dispatches = 0;
  const client = {
    async query(config) {
      dispatches++;
      // These timers overlap for concurrent calls and only model dispatch delay.
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      return driver.query(config);
    },
  };
  const start = performance.now();
  const rows = await strategy.read(client, queries);
  const elapsed = performance.now() - start;
  assert.equal(dispatches, strategy.dispatches, strategy.name);
  return { elapsed, rows, dispatches };
}

function summarize(measurements) {
  const times = measurements.map((m) => m.elapsed).sort((a, b) => a - b);
  const middle = times.length / 2;
  const p50 = (times[middle - 1] + times[middle]) / 2;
  const p95 = times[Math.ceil(times.length * 0.95) - 1];
  return {
    dispatches: measurements[0].dispatches,
    p50Ms: Number(p50.toFixed(2)),
    p95Ms: Number(p95.toFixed(2)),
  };
}

async function compare(driver, rowsPerQuery, delayMs) {
  const queries = Array.from({ length: readCount }, (_, index) => ({
    text: sql,
    values: [index * rowsPerQuery + 1, (index + 1) * rowsPerQuery],
  }));
  const reference = await strategies[0].read(driver, queries);
  for (const rows of reference) {
    assert.equal(rows.length, rowsPerQuery);
  }
  const measurements = new Map(strategies.map(({ name }) => [name, []]));
  for (let round = 0; round < samples + warmups; round++) {
    for (let offset = 0; offset < strategies.length; offset++) {
      const strategy = strategies[(round + offset) % strategies.length];
      const { elapsed, rows, dispatches } = await measure(
        driver,
        strategy,
        queries,
        delayMs,
      );
      assert.deepEqual(rows, reference, strategy.name);
      if (round >= warmups) {
        measurements.get(strategy.name).push({ elapsed, dispatches });
      }
    }
  }
  for (const [strategy, results] of measurements) {
    console.log(
      JSON.stringify({ rowsPerQuery, delayMs, strategy, samples, ...summarize(results) }),
    );
  }
}

const delays = readDelays();
const container = await new PostgreSqlContainer("postgres:16-alpine").start();
const pool = new pg.Pool({
  connectionString: container.getConnectionUri(),
  max: readCount,
});
try {
  await pool.query("CREATE TABLE items (id integer PRIMARY KEY, label text NOT NULL)");
  await pool.query(
    "INSERT INTO items SELECT i, lpad(i::text, 256, 'x') FROM generate_series(1, $1::int) i",
    [readCount * Math.max(...sizes)],
  );
  await pool.query("ANALYZE items");
  await Promise.all(Array.from({ length: readCount }, () => pool.query("SELECT 1")));
  const driver = adaptNodePgPool(pool);
  for (const size of sizes) {
    for (const delay of delays) {
      await compare(driver, size, delay);
    }
  }
} finally {
  try {
    await pool.end();
  } finally {
    await container.stop();
  }
}
