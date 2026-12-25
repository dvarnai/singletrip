# Measuring read latency and pool contention

After you [organize a request](./eliminating-waterfalls.md), verify two things separately. Did the reads share one trip? Did that improve the request under realistic load? A single trip can still spend time scanning, transferring and decoding large results.

## Choose a comparison

The two benchmarks compare the same four ways to return three ordered result sets. Run them from a checkout after `npm ci`. The npm commands build the package before starting the harness.

| Strategy        | Driver calls per request | How it gets the rows                                                                                                      |
| --------------- | -----------------------: | ------------------------------------------------------------------------------------------------------------------------- |
| `sequential pg` |                        3 | Await each query in turn.                                                                                                 |
| `parallel pg`   |                        3 | Start all three reads together. They compete for available connections.                                                   |
| `singletrip`    |                        1 | Give each request a fresh session and batch the three reads through `Promise.all`.                                        |
| `manual pg`     |                        1 | Read all three adjacent ranges at once and split the ordered result locally. This shortcut relies on gapless fixture IDs. |

Use the [local baseline](#local-baseline) to vary network delay and result size. Use [concurrent load](#concurrent-load) to vary the number of callers sharing the pool. Both use a disposable PostgreSQL 16 container by default. [Remote benchmarking](#measuring-a-real-network-path) is optional.

## Local baseline

```sh
npm run benchmark:reads
npm run benchmark:reads -- --delay-ms 0
```

[The baseline](https://github.com/dvarnai/singletrip/blob/main/scripts/benchmark-reads.mjs) starts disposable PostgreSQL 16 in Docker. It creates an indexed table, warms a three-connection pool and varies the payload between one and 500 rows per query. It rotates strategy order across four warmups and 24 measured samples. Each result must match sequential `pg`.

Default runs use zero and 35 ms of timer delay before each dispatch. The delays overlap when reads are concurrent. This models one component of network cost. It does not simulate bandwidth, packet loss, connection setup or a real proxy.

## Concurrent load

```sh
npm run benchmark:load
npm run benchmark:load -- --pool-sizes 1,4,8 --concurrency 8 --samples 500 --warmups 32 --rows 100
```

[The load harness](https://github.com/dvarnai/singletrip/blob/main/scripts/benchmark-load.mjs) starts its own disposable PostgreSQL 16 container by default. It runs only read-only queries using `pg_catalog.generate_series` to produce adjacent integer ranges and 256-byte ASCII labels. No application tables, extensions, schema setup or persistent fixtures are involved. There is no artificial delay. This measures the cost of generating and transporting rows. The baseline uses a different query plan, so compare strategies within each harness.

| Option          | Default | Meaning                                                                                                  |
| --------------- | ------: | -------------------------------------------------------------------------------------------------------- |
| `--pool-sizes`  |   `1,4` | Comma-separated connection caps, each from 1 to 64. Each distinct cap gets a new pool.                   |
| `--concurrency` |       8 | Concurrent request workers, from 1 to 128.                                                               |
| `--samples`     |      48 | Total timed requests per strategy and pool size, from the worker count to 100,000.                       |
| `--warmups`     |       8 | Untimed requests per strategy and pool size, from 0 to 10,000.                                           |
| `--rows`        |     100 | Rows per query, from 1 to 4,096. A request returns three times this many rows.                           |
| `--max-post-ms` |     off | Fail if singletrip median processing time after the last driver response exceeds this many milliseconds. |
| `--remote`      |     off | Use the PostgreSQL endpoint in `SINGLETRIP_BENCHMARK_URL`.                                               |

## Reading the results

First check `dispatchesPerRequest` and result equivalence. Compare `p50Ms` and `p95Ms` under the same pool cap. If the number of calls falls but latency stays high, look at pool wait, bytes transferred and `afterLastDispatch`. Try reducing columns or rows before adding pool capacity.

Each successful strategy prints one JSON record per pool cap. To capture only JSON lines, build once with `npm run build` and invoke `node scripts/benchmark-load.mjs` with the same flags.

The harness opens the pool before timing. Each strategy first checks its complete result against sequential `pg`, then warms up and runs as an independent block. Workers immediately take the next request when they finish. The harness asserts the expected dispatch count and result-set count on every timed request.

| Field                                            | Interpretation                                                                                                                                                                                                                                                                          |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `p50Ms`, `p95Ms`                                 | Request latency in milliseconds, including pool acquisition, scheduling, server execution, transfer and client decoding. The median averages the two middle samples for even counts. The p95 uses the nearest rank.                                                                     |
| `requestsPerSecond`                              | Timed requests divided by elapsed wall time across all workers. Warmup and setup are excluded.                                                                                                                                                                                          |
| `dispatchesPerRequest`                           | Observed driver calls per request. Concurrent calls may overlap.                                                                                                                                                                                                                        |
| `poolWaitPerDispatch`                            | Median and p95 milliseconds from requesting a client to checkout. Includes queueing, scheduling and any reconnection. Parallel waits can overlap within a request.                                                                                                                      |
| `resultJsonBytes`                                | UTF-8 bytes in the decoded reference result serialized as JSON. This is the logical application payload for one request.                                                                                                                                                                |
| `receivedBytesPerRequest`, `sentBytesPerRequest` | Mean bytes per request observed from the `pg` connection stream counters while each client is checked out. These include PostgreSQL protocol traffic. TLS and network framing depend on the stream, and the counters exclude initial connection setup. Missing counters produce `null`. |
| `beforeFirstDispatch`                            | Time from request start until the first pool checkout starts, including scheduling and SQL preparation.                                                                                                                                                                                 |
| `driverPerDispatch`                              | Time from checkout to query completion, including database execution, transport and driver decoding.                                                                                                                                                                                    |
| `afterLastDispatch`                              | Time from the last query completion to the returned application rows, including result routing and field parsing.                                                                                                                                                                       |
| `clientCpuMs`                                    | Node process user and system CPU time across the timed block, including the benchmark harness.                                                                                                                                                                                          |
| `containerCpuMs`                                 | CPU time used by the local PostgreSQL container during the timed block, from Linux cgroup counters when available. Includes background processes and the sampling overhead. Remote runs and unavailable counters report `null`.                                                         |

Repeat runs, vary one factor at a time and use enough samples for a stable tail. Fixed strategy order, garbage collection and contention from other workloads can affect short runs. Closed-loop workers reduce the arrival rate when requests slow down. Use database-side monitoring for remote CPU and repeat with representative application queries before choosing a production pool cap. A lower dispatch count alone cannot establish a latency or throughput improvement.

## Example local run

```sh
npm run benchmark:load -- --pool-sizes 1,4 --concurrency 8 --samples 96 --warmups 16 --rows 100
```

One run on Node 26.13.1 with Docker PostgreSQL 16 returned three sets of 100 rows per request. Each decoded result was 83,299 JSON bytes. Calls and bytes are per request. Latency and wait are in milliseconds. Wait is per dispatch and CPU is the database container's total milliseconds across the 96 timed requests.

| Pool cap | Strategy      | Calls |   p50 |   p95 | Requests/s | Wait p95 |   CPU | Bytes in | Bytes out |
| -------: | ------------- | ----: | ----: | ----: | ---------: | -------: | ----: | -------: | --------: |
|        1 | sequential pg |     3 | 15.01 | 16.48 |        529 |     4.99 | 118.3 |    82344 |       586 |
|        1 | parallel pg   |     3 | 14.11 | 15.68 |        556 |    14.53 | 118.7 |    82344 |       586 |
|        1 | singletrip    |     1 | 12.75 | 14.38 |        612 |    12.27 | 163.5 |    78854 |      1669 |
|        1 | manual pg     |     1 |  6.59 |  7.96 |      1,177 |     7.06 |  71.3 |    82176 |       194 |
|        4 | sequential pg |     3 |  3.68 |  5.98 |      1,988 |     0.77 |  94.9 |    82344 |       586 |
|        4 | parallel pg   |     3 |  3.48 |  4.78 |      2,164 |     4.05 |  88.1 |    82344 |       586 |
|        4 | singletrip    |     1 |  3.54 |  4.55 |      2,078 |     2.45 | 149.5 |    78854 |      1669 |
|        4 | manual pg     |     1 |  1.93 |  3.30 |      3,744 |     1.70 |  74.5 |    82176 |       194 |

The hand-written query was fastest at both pool caps. The fixture makes a single range scan straightforward. With one connection, SingleTrip returned the same rows in one call and had a lower median than either three-call approach. With four connections, parallel `pg` had a slightly lower median and used less database CPU than SingleTrip. Small differences in one short run can reflect noise. Repeat the test using representative data and the network path your application uses.

## Measuring the cost of returning rows

Use one worker to isolate the work around a single dispatch. For example, these commands use the default local container.

```bash
npm run benchmark:load -- --pool-sizes 1 --concurrency 1 --samples 300 --warmups 40 --rows 1
npm run benchmark:load -- --pool-sizes 1 --concurrency 1 --samples 180 --warmups 40 --rows 500 --max-post-ms 0.5
```

The timing threshold is optional. The example uses 0.5 ms as a local limit on result processing time for large batches. Calibrate it on the machine that runs the comparison. The normal quality suite checks exact results, dispatch counts and redundant SQL scans without relying on machine speed.

A local experiment compared two result encodings with the same SQL generator. One encoded each PostgreSQL record as a string in a JSON array. The other sent records directly after a JSON metadata header. The load harness used a shared PostgreSQL 16 container on Node 26.13.1 and alternated which encoding ran first over four pairs. Each block used the counts above. Each request returned three sets in one driver call. Both encodings returned the same results as ordinary `pg`. Times below are medians of the four block statistics, in milliseconds. Phase percentiles are independent.

| Rows per read | Encoding            | Request p50 | Request p95 | Preparation p50 | Driver p50 | After driver p50 | Requests/s |
| ------------: | ------------------- | ----------: | ----------: | --------------: | ---------: | ---------------: | ---------: |
|             1 | JSON-quoted records |       0.780 |       0.878 |           0.055 |      0.699 |            0.018 |      1,256 |
|             1 | Direct records      |       0.800 |       0.914 |           0.051 |      0.721 |            0.020 |      1,217 |
|           500 | JSON-quoted records |       5.724 |       6.347 |           0.064 |      4.908 |            0.714 |        173 |
|           500 | Direct records      |       4.695 |       5.218 |           0.051 |      4.378 |            0.212 |        211 |

At 500 rows, median request time fell about 18%. Median client CPU per 180-request block went from 297 to 172 ms and container CPU from 910 to 807 ms. The optimized read envelope carries PostgreSQL records directly after a JSON metadata header. This removes a layer of JSON quoting and reduces temporary allocations when decoding. It still materializes rows. With one row per read, preparation got slightly faster but median request time increased by 0.020 ms. These measurements cover a local read fixture. Remote latency and application-specific queries require separate measurement.

## Measuring a real network path

Use an isolated benchmark database with an approved connection and traffic budget. Supply a PostgreSQL connection URL with host and database through the process environment as `SINGLETRIP_BENCHMARK_URL`. Keep credentials out of command arguments and saved results. Start small.

```sh
npm run benchmark:load -- --remote --pool-sizes 1,2 --concurrency 2 --samples 20 --warmups 4 --rows 1
```

Both the dedicated environment variable and `--remote` are required for a remote run. The URL alone leaves Docker mode selected. Remote errors omit connection details. Run the benchmark from the application region and record the database region, PostgreSQL version, Node version, commit, pool limits and proxy configuration separately. A direct Node connection measures that path only. To assess a proxy, point the harness at its PostgreSQL endpoint from a client that can reach it.
