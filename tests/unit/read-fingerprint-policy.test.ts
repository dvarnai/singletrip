import { describe, expect, it } from "vitest";
import { canonicalizePgReadPayload } from "../../src/connectors/pg/index.ts";
import {
  SingleTripCoordinator,
  buildQueryFingerprint,
  computeReadItemDedupKey,
  deduplicatePendingReads,
  executeCompiledFusePlan,
  hasVolatileSqlFunction,
} from "../../src/index.ts";
import type { DatabaseConnector, ReadBatchItem } from "../../src/index.ts";

function probe(
  policy: Pick<DatabaseConnector, "canonicalizeRead" | "fingerprintReadSql">,
) {
  const calls: string[][] = [];
  const coordinator = new SingleTripCoordinator({
    dialectName: "custom",
    capabilities: {
      supportsReadFusion: true,
      supportsAtomicMutationPlan: false,
      supportsReturning: false,
      supportsUnifiedFusePlan: true,
    },
    ...policy,
    executeReadBatch(items) {
      calls.push(items.map((item) => item.label));
      return Promise.resolve(items.map((item) => item.decodeRows([item.label])));
    },
    executeUnifiedPlan(plan) {
      calls.push(plan.steps.map((step) => step.label));
      return Promise.resolve({
        ok: true,
        failedGuards: [],
        stepRows: Object.fromEntries(plan.steps.map((step) => [step.id, [step.label]])),
      });
    },
    executeMutationPlan() {
      throw new Error("Unexpected mutation");
    },
  });
  return { calls, coordinator };
}

function read(
  label: string,
  sql: string,
  params: readonly unknown[] = [],
): ReadBatchItem {
  return { label, payload: { sql, params }, decodeRows: (rows) => rows };
}

function pending(item: ReadBatchItem) {
  return { item, resolve: () => undefined, reject: () => undefined };
}

describe("Connector-owned read fingerprints", () => {
  it("keeps every read in one batch when a connector has no deduplication policy", async () => {
    const { coordinator, calls } = probe({});
    const results = await Promise.all([
      coordinator.enqueueRead(read("first", "SELECT 1")),
      coordinator.enqueueRead(read("second", "SELECT 1")),
    ]);
    expect(results).toEqual([["first"], ["second"]]);
    expect(calls).toEqual([["first", "second"]]);
    expect(coordinator.metrics().roundTripsUsed).toBe(1);
  });

  it.each(["batch", "fused"])("applies dialect rules to %s reads", async (mode) => {
    const { coordinator, calls } = probe({
      fingerprintReadSql: (sql) => (sql.includes("tick()") ? null : sql.trim()),
    });
    const execute = () =>
      Promise.all([
        coordinator.enqueueRead(read("a", "SELECT random() ", [1])),
        coordinator.enqueueRead(read("b", "SELECT random()", [1])),
        coordinator.enqueueRead(read("c", "SELECT random()", [2])),
        coordinator.enqueueRead(read("d", "SELECT tick()")),
        coordinator.enqueueRead(read("e", "SELECT tick()")),
      ]);
    const result =
      mode === "batch"
        ? await execute()
        : await executeCompiledFusePlan(undefined, [coordinator], {
            targetName: "customPolicy",
            hasWrites: false,
            execute,
          });
    expect(result).toEqual([["a"], ["a"], ["c"], ["d"], ["e"]]);
    expect(calls).toEqual([["a", "c", "d", "e"]]);
    expect(coordinator.metrics()).toMatchObject({
      roundTripsUsed: 1,
      deduplicatedStatements: 1,
    });
  });

  it("preserves PostgreSQL volatility defaults on the public standalone helpers", () => {
    const sql = "SELECT pg_advisory_lock(42)";
    expect(hasVolatileSqlFunction(sql)).toBe(true);
    expect(buildQueryFingerprint(sql, [], undefined, undefined)).toBeNull();
    const duplicate = pending(read("volatile", sql));
    expect(
      deduplicatePendingReads([duplicate, duplicate], true).physicalItems,
    ).toHaveLength(2);
  });

  it("separates guards from typed projections and respects distinct driver parsers", () => {
    const sql = "SELECT id FROM members WHERE id = $1";
    const guard = { ...read("guard:member", sql, [1]), resultMode: "array" as const };
    const typed = { ...read("proxy", sql, [1]), driverOptions: { types: {} } };
    const other = { ...typed, driverOptions: { types: {} } };
    expect(computeReadItemDedupKey(guard, canonicalizePgReadPayload).key).not.toBe(
      computeReadItemDedupKey(typed, canonicalizePgReadPayload).key,
    );
    for (const items of [
      [guard, typed],
      [typed, guard],
      [typed, other],
    ]) {
      const batch = deduplicatePendingReads(
        items.map(pending),
        true,
        canonicalizePgReadPayload,
      );
      expect(batch.physicalItems).toHaveLength(2);
    }
    const shared = deduplicatePendingReads(
      [pending(typed), pending({ ...typed, resultMode: "array" })],
      true,
      canonicalizePgReadPayload,
    );
    expect(shared.physicalItems).toHaveLength(1);
  });
});
