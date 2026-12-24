import { describe, expect, it, vi } from "vitest";
import {
  checkPostBudget,
  readContainerCpuMs,
  readOptions,
  runLoad,
} from "../../scripts/benchmarks/load.mjs";

const strategy = {
  name: "two sequential reads",
  dispatches: 2,
  async read(client, queries) {
    const first = await client.query(queries[0]);
    const second = await client.query(queries[1]);
    return [first.rows, second.rows];
  },
};

describe("concurrent read benchmark", () => {
  it("uses a remote target only with both the flag and a dedicated URL", () => {
    const env = { SINGLETRIP_BENCHMARK_URL: "postgresql://db.example.test/bench" };
    expect(readOptions([], env).target).toBe("docker");
    expect(() => readOptions(["--remote"], {})).toThrow("SINGLETRIP_BENCHMARK_URL");
    expect(() =>
      readOptions(["--remote"], { DATABASE_URL: env.SINGLETRIP_BENCHMARK_URL }),
    ).toThrow("SINGLETRIP_BENCHMARK_URL");
    const options = readOptions(["--remote", "--pool-sizes", "2,4,2"], env);
    expect(options.target).toBe("remote");
    expect(options.poolSizes).toEqual([2, 4]);
    expect(JSON.stringify(options)).not.toContain("db.example.test");
  });

  it("rejects malformed or out-of-range arguments without echoing input", () => {
    for (const args of [
      ["--pool-sizes", "1,0"],
      ["--concurrency", "5", "--samples", "4"],
      ["--rows", "1.5"],
      ["--max-post-ms", "0"],
      ["--max-post-ms", "Infinity"],
      ["--warmups", "-2"],
    ]) {
      expect(() => readOptions(args, {})).toThrow();
    }
    expect(() => readOptions(["--remote", "unexpected"], {})).toThrow(
      "Invalid load benchmark arguments. See docs/benchmarking.md.",
    );
  });

  it("bounds workers and totals stream byte deltas across all dispatches", async () => {
    let active = 0;
    let peak = 0;
    const release = vi.fn(() => {
      active--;
    });
    const pool = {
      connect() {
        active++;
        peak = Math.max(peak, active);
        const stream = { bytesRead: 1000, bytesWritten: 500 };
        return Promise.resolve({
          connection: { stream },
          query(payload) {
            stream.bytesRead += payload;
            stream.bytesWritten += 12;
            return Promise.resolve({ rows: [{}] });
          },
          release,
        });
      },
    };
    const metrics = await runLoad(pool, strategy, [20, 32], 7, 3);
    expect(peak).toBe(3);
    expect(active).toBe(0);
    expect(release).toHaveBeenCalledTimes(14);
    expect(metrics.dispatchesPerRequest).toBe(2);
    expect(metrics.receivedBytesPerRequest).toBe(52);
    expect(metrics.sentBytesPerRequest).toBe(24);
    expect(metrics.p95Ms).toBeGreaterThanOrEqual(metrics.p50Ms);
    expect(metrics.poolWaitPerDispatch.p95Ms).toBeGreaterThanOrEqual(0);
    expect(metrics.requestsPerSecond).toBeGreaterThan(0);
    expect(metrics.clientCpuMs).toBeGreaterThanOrEqual(0);
    for (const phase of [
      metrics.beforeFirstDispatch,
      metrics.driverPerDispatch,
      metrics.afterLastDispatch,
    ]) {
      expect(phase.p50Ms).toBeGreaterThanOrEqual(0);
      expect(phase.p95Ms).toBeGreaterThanOrEqual(phase.p50Ms);
    }
  });

  it("applies an optional post-dispatch threshold to singletrip only", () => {
    const metrics = { strategy: "singletrip", afterLastDispatch: { p50Ms: 1.2 } };
    const { maxPostMs } = readOptions(["--max-post-ms", "1.2"], {});
    expect(() => checkPostBudget(metrics, maxPostMs)).not.toThrow();
    expect(() => checkPostBudget(metrics, null)).not.toThrow();
    expect(() => checkPostBudget(metrics, 1)).toThrow("--max-post-ms");
    expect(() =>
      checkPostBudget({ ...metrics, strategy: "parallel pg" }, 1),
    ).not.toThrow();
  });

  it("releases the checked-out client when a query rejects", async () => {
    const release = vi.fn();
    const error = new Error("offline");
    const client = { release, query: () => Promise.reject(error) };
    const pool = { connect: () => Promise.resolve(client) };
    await expect(runLoad(pool, strategy, [1, 2], 1, 1)).rejects.toBe(error);
    expect(release).toHaveBeenCalledOnce();
  });

  it("converts both cgroup clocks to milliseconds and distinguishes unavailable counters", async () => {
    const exec = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 0,
        output: "usage_usec 12500\nuser_usec 1100\n",
      })
      .mockResolvedValueOnce({ exitCode: 1, output: "" })
      .mockResolvedValueOnce({ exitCode: 0, output: "35000000\n" })
      .mockRejectedValueOnce(new Error("not available"));
    await expect(readContainerCpuMs({ exec })).resolves.toBe(12.5);
    await expect(readContainerCpuMs({ exec })).resolves.toBe(35);
    await expect(readContainerCpuMs({ exec })).resolves.toBeNull();
    await expect(readContainerCpuMs(undefined)).resolves.toBeNull();
  });
});
