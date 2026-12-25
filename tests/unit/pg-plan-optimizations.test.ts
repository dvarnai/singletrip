import { describe, expect, it, vi } from "vitest";
import { createCteColumnToken, GuardRejectedError } from "../../src/index.ts";
import type { ReadBatchItem, UnifiedFusePlanSpec } from "../../src/index.ts";
import { createPgSession, PostgresConnector } from "../../src/connectors/pg/index.ts";
import type { PgDriverClient } from "../../src/connectors/pg/index.ts";
import type { PlanReporter } from "../../src/core/types/plan-reporter.ts";

const schema = {
  members: { tableName: "members", primaryKey: ["id"] },
  events: { tableName: "events", primaryKey: ["id"] },
  books: { tableName: "books", primaryKey: ["id"] },
};

function setup(rows: readonly unknown[] = []) {
  const query = vi.fn<PgDriverClient["query"]>(() => Promise.resolve({ rows }));
  const connector = new PostgresConnector({ query });
  const report = vi.fn<PlanReporter>();
  const savings = vi.fn<(saved: number) => void>();
  return { connector, query, report, savings };
}

function read(
  sql: string,
  params: readonly unknown[],
  label = "read",
): ReadBatchItem<readonly unknown[]> {
  return {
    label,
    payload: { sql, params },
    driverOptions: { singletripSchemaMetadata: schema },
    decodeRows: (rows) => rows,
  };
}

const event = (id: number) => read("SELECT label FROM events WHERE id=$1", [id]);
const book = (id: number) => read("SELECT title FROM books WHERE id=$1", [id]);
const member = read("SELECT role FROM members WHERE id=$1", [7]);
const admission = read(
  "SELECT 1 FROM members WHERE id=$1 AND role=$2",
  [7, "admin"],
  "guard:membership",
);

describe("Reported PostgreSQL read optimizations", () => {
  it("reports a group reduced to a native query and preserves routing and savings", async () => {
    const { connector, report, savings, query } = setup([
      [2, "second", "2"],
      [1, "first", "1"],
    ]);
    const result = await connector.executeReadBatch(
      [event(1), event(2)],
      savings,
      report,
    );
    expect(result).toStrictEqual([[{ label: "first" }], [{ label: "second" }]]);
    expect(report.mock.calls).toEqual([["primary-key-coalescing", [0, 1]]]);
    expect(savings).toHaveBeenCalledExactlyOnceWith(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0].text).toContain("ANY($1)");
  });

  it("maps shared guards to their original positions after two unrelated reductions", async () => {
    const { connector, report, savings, query } = setup();
    const otherGuard = { ...admission, label: "guard:permission" };
    const items = [event(1), admission, book(1), event(2), member, book(2), otherGuard];
    const result = await connector.executeReadBatch(items, savings, report);
    expect(result).toHaveLength(items.length);
    expect(report.mock.calls).toEqual([
      ["primary-key-coalescing", [0, 3]],
      ["primary-key-coalescing", [2, 5]],
      ["guard-read-reuse", [1, 4, 6]],
    ]);
    expect(savings).toHaveBeenCalledExactlyOnceWith(2);
    const sql = query.mock.calls[0]?.[0].text;
    expect(sql?.match(/WITH ORDINALITY/gu)).toHaveLength(2);
    expect(sql?.match(/SELECT 1 FROM "_st_shared_r3"/gu)).toHaveLength(2);
  });

  it("includes every source of a merged read reused by a guard", async () => {
    const { connector, report, savings } = setup();
    await connector.executeReadBatch(
      [member, admission, read("SELECT id FROM members WHERE id=$1", [7])],
      savings,
      report,
    );
    expect(report.mock.calls).toEqual([
      ["primary-key-coalescing", [0, 2]],
      ["guard-read-reuse", [0, 1, 2]],
    ]);
    expect(savings).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("reports standalone guard sharing without treating it as a removed statement", async () => {
    const { connector, report, savings } = setup();
    await connector.executeReadBatch([member, event(1), admission], savings, report);
    expect(report.mock.calls).toEqual([["guard-read-reuse", [0, 2]]]);
    expect(savings).not.toHaveBeenCalled();
  });

  it("omits disabled and ineligible optimizations even when SQL contains similar text", async () => {
    const { connector, report, savings } = setup();
    const disabled = [event(1), event(2), admission, member].map((item) => ({
      ...item,
      driverOptions: {
        ...item.driverOptions,
        singletripOptimizerOptions: {
          coalescePkPointLookups: false,
          reusePkReadsForGuards: false,
        },
      },
    }));
    await connector.executeReadBatch(disabled, savings, report);
    await connector.executeReadBatch(
      [
        event(1),
        read("SELECT label FROM events WHERE id=$1::int", [2]),
        admission,
        read("SELECT role FROM members WHERE id=$1", [8]),
        read("SELECT '_st_shared_r1 WITH ORDINALITY'", []),
      ],
      savings,
      report,
    );
    const custom = [event(1), event(2)].map((item) => ({
      ...item,
      driverOptions: {
        ...item.driverOptions,
        types: { getTypeParser: () => (value: string) => value },
      },
    }));
    await connector.executeReadBatch(custom, savings, report);
    expect(report).not.toHaveBeenCalled();
    expect(savings).not.toHaveBeenCalled();
  });

  it("reports only dispatched automatic guard groups, using physical read positions", async () => {
    const { connector, report, savings, query } = setup([[true, [true], "{}\n", "{}\n"]]);
    const guards = [{ name: "role", query: admission.payload }];
    const items = [member, event(1), event(2)];
    const dispatch = connector.prepareGuardedReads(
      guards,
      items,
      [member, member, event(1), event(2)],
      report,
    );
    expect(report).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(await dispatch(savings)).toStrictEqual([[], [], []]);
    expect(report.mock.calls).toEqual([["primary-key-coalescing", [1, 2]]]);
    expect(savings).toHaveBeenCalledExactlyOnceWith(1);
    expect(query.mock.calls[0]?.[0].text).not.toContain("_st_shared_r");
  });

  it("maps coalesced keys back through deduplication and an automatic guard", async () => {
    const { query } = setup([[true, [true], "{}\n"]]);
    const session = createPgSession({
      client: { query },
      sessionOptions: { schemaMetadata: schema },
    });
    session.addContextGuard("role", admission.payload);
    const load = (id: number) =>
      session.db.query("SELECT label FROM events WHERE id=$1", [id]);
    const results = await Promise.all([load(1), load(1), load(2)]);
    expect(results.map((result) => result.rows)).toEqual([[], [], []]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(session.inspectPlan().attempts[0]?.optimizations).toEqual([
      { kind: "deduplication", operations: [1, 2] },
      { kind: "primary-key-coalescing", operations: [1, 3] },
    ]);
    expect(session.metrics()).toMatchObject({
      logicalStatements: 4,
      statementsExecuted: 2,
      deduplicatedStatements: 2,
      roundTripsUsed: 1,
    });
  });

  it("keeps an emitted optimization on denial while suppressing all result callbacks", async () => {
    const { connector, report, savings } = setup([[false, [false], null]]);
    const dispatch = connector.prepareGuardedReads(
      [{ name: "role", query: admission.payload }],
      [event(1), event(2)],
      undefined,
      report,
    );
    await expect(dispatch(savings)).rejects.toBeInstanceOf(GuardRejectedError);
    expect(report.mock.calls).toEqual([["primary-key-coalescing", [0, 1]]]);
    expect(savings).not.toHaveBeenCalled();
  });
});

function dependentReads(enabled: boolean, existing: boolean): UnifiedFusePlanSpec {
  const tenant = "tenant";
  const source = createCteColumnToken("_st_r0", ["id"], "scalar");
  const fk = {
    columns: ["org_id", "deal_id"],
    referencedTable: "deals",
    referencedColumns: ["org_id", "id"],
  };
  const child = {
    sql:
      "SELECT id FROM deal_events WHERE deal_id=$1" + (existing ? " AND org_id=$2" : ""),
    params: existing ? [source, tenant] : [source],
  };
  const payloads = [
    {
      sql: "SELECT id, org_id FROM deals WHERE org_id=$1 AND id=$2",
      params: [tenant, 7],
    },
    child,
    { sql: "SELECT title FROM books WHERE id=$1", params: [5] },
    child,
  ];
  return {
    optimizer: { propagateCompositeKeyPredicates: enabled },
    schemaMetadata: {
      deals: {
        tableName: "deals",
        primaryKey: ["id"],
        uniqueColumns: [["org_id", "id"]],
      },
      deal_events: {
        tableName: "deal_events",
        primaryKey: ["org_id", "id"],
        notNullColumns: ["deal_id"],
        compositeForeignKeys: [fk],
      },
    },
    steps: payloads.map((payload, i) => ({
      id: "_st_r" + String(i),
      kind: "read",
      label: "query",
      payload,
      resultMode: "array",
      hasReturning: true,
      decodeRows: (rows) => rows,
    })),
    guards: [{ id: "_st_g0", rawQuery: { sql: "SELECT 1", params: [] } }],
    sequence: [
      { type: "guard", id: "_st_g0" },
      ...payloads.map((_, i) => ({ type: "step" as const, id: "_st_r" + String(i) })),
    ],
  };
}

describe("Reported PostgreSQL fused optimizations", () => {
  it("reports only the steps receiving new predicates, excluding separate guards", async () => {
    const { connector, report, query } = setup([[true, [true], [], [], [], []]]);
    const plan = dependentReads(true, false);
    await connector.executeUnifiedPlan(plan, report);
    expect(report.mock.calls).toEqual([["predicate-pushdown", [1, 3]]]);
    expect(
      query.mock.calls[0]?.[0].text.match(/"deal_events"\."org_id" = \$/gu),
    ).toHaveLength(2);
    await connector.executeUnifiedPlan(plan);
    expect(query.mock.calls[1]?.[0].text).toBe(query.mock.calls[0]?.[0].text);
    expect(query.mock.calls[1]?.[0].values).toStrictEqual(
      query.mock.calls[0]?.[0].values,
    );
  });

  it("skips disabled or redundant pushdown", async () => {
    const { connector, report } = setup([[true, [true], [], [], [], []]]);
    await connector.executeUnifiedPlan(dependentReads(false, false), report);
    await connector.executeUnifiedPlan(dependentReads(true, true), report);
    expect(report).not.toHaveBeenCalled();
  });

  it("omits pushdown when the projected alias conceals a different parent column", async () => {
    const { connector, report, query } = setup([[true, [true], [], [], [], []]]);
    const plan = dependentReads(true, false);
    const steps = plan.steps.map((step, index) =>
      index
        ? step
        : {
            ...step,
            payload: {
              ...step.payload,
              sql: "SELECT other_id AS id, org_id FROM deals WHERE org_id=$1 AND id=$2",
            },
          },
    );
    await connector.executeUnifiedPlan({ ...plan, steps }, report);
    expect(report).not.toHaveBeenCalled();
    expect(query.mock.calls[0]?.[0].text).not.toContain('"deal_events"."org_id" =');
  });
});
