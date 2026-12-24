import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

function integer(name, value, min, max) {
  const parsed = Number(value);
  if (!/^\d+$/u.test(value) || parsed < min || parsed > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

export function readOptions(args, env) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        "pool-sizes": { type: "string", default: "1,4" },
        concurrency: { type: "string", default: "8" },
        samples: { type: "string", default: "48" },
        warmups: { type: "string", default: "8" },
        rows: { type: "string", default: "100" },
        remote: { type: "boolean", default: false },
      },
    }));
  } catch {
    // Never echo command-line input. A user may accidentally supply a URL.
    throw new Error("Invalid load benchmark arguments. See docs/benchmarking.md.");
  }
  const poolSizes = values["pool-sizes"]
    .split(",")
    .map((size) => integer("pool-sizes", size, 1, 64));
  const concurrency = integer("concurrency", values.concurrency, 1, 128);
  if (values.remote) {
    const url = URL.parse(env.SINGLETRIP_BENCHMARK_URL);
    if (
      !url ||
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !url.hostname ||
      url.pathname.length < 2
    ) {
      throw new Error(
        "--remote requires SINGLETRIP_BENCHMARK_URL with a PostgreSQL host and database.",
      );
    }
  }
  return {
    target: values.remote ? "remote" : "docker",
    poolSizes: [...new Set(poolSizes)],
    concurrency,
    samples: integer("samples", values.samples, concurrency, 100000),
    warmups: integer("warmups", values.warmups, 0, 10000),
    rowsPerQuery: integer("rows", values.rows, 1, 4096),
  };
}

export async function readContainerCpuMs(container) {
  if (!container) {
    return null;
  }
  try {
    const v2 = await container.exec(["cat", "/sys/fs/cgroup/cpu.stat"]);
    const match = /^usage_usec\s+(\d+)$/mu.exec(v2.output);
    if (v2.exitCode === 0 && match) {
      return Number(match[1]) / 1000;
    }
    const v1 = await container.exec(["cat", "/sys/fs/cgroup/cpuacct/cpuacct.usage"]);
    if (v1.exitCode === 0 && /^\d+$/u.test(v1.output.trim())) {
      return Number(v1.output.trim()) / 1000000;
    }
  } catch {
    // CPU accounting can be unavailable with some container runtimes.
  }
  return null;
}

function byteDelta(start, end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start
    ? end - start
    : null;
}

async function dispatch(pool, config, measurements) {
  const queued = performance.now();
  const client = await pool.connect();
  try {
    const wait = performance.now() - queued;
    // Snapshot while the client is checked out exclusively for this dispatch.
    const stream = client.connection?.stream;
    const read = stream?.bytesRead;
    const written = stream?.bytesWritten;
    const result = await client.query(config);
    measurements.push({
      wait,
      received: byteDelta(read, stream?.bytesRead),
      sent: byteDelta(written, stream?.bytesWritten),
    });
    return result;
  } finally {
    client.release();
  }
}

function rounded(value) {
  return Number(value.toFixed(3));
}

function percentiles(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  return {
    p50Ms: rounded((sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2),
    p95Ms: rounded(sorted[Math.ceil(sorted.length * 0.95) - 1]),
  };
}

function bytesPerRequest(measurements, key, samples) {
  if (measurements.some((m) => m[key] === null)) {
    return null;
  }
  return rounded(measurements.reduce((total, m) => total + m[key], 0) / samples);
}

export async function runLoad(pool, strategy, queries, samples, concurrency) {
  const timings = [];
  const measurements = [];
  let remaining = samples;
  async function worker() {
    while (remaining > 0) {
      remaining--;
      const request = [];
      const client = { query: (config) => dispatch(pool, config, request) };
      const start = performance.now();
      const rows = await strategy.read(client, queries);
      timings.push(performance.now() - start);
      assert.equal(request.length, strategy.dispatches, strategy.name);
      assert.equal(rows.length, queries.length, strategy.name);
      measurements.push(...request);
    }
  }

  const started = performance.now();
  await Promise.all(Array.from({ length: Math.min(concurrency, samples) }, worker));
  const elapsed = performance.now() - started;
  return {
    strategy: strategy.name,
    dispatchesPerRequest: measurements.length / samples,
    ...percentiles(timings),
    requestsPerSecond: rounded((samples * 1000) / elapsed),
    poolWaitPerDispatch: percentiles(measurements.map((m) => m.wait)),
    receivedBytesPerRequest: bytesPerRequest(measurements, "received", samples),
    sentBytesPerRequest: bytesPerRequest(measurements, "sent", samples),
  };
}
