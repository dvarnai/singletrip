import { describe, expect, it } from "vitest";
import {
  canonicalizePgReadPayload,
  compilePgFusePlan,
  compilePgReadEnvelope,
  parseSimplePgSelect,
  planPkPointLookupCoalescing,
} from "../../src/connectors/pg/index.ts";
import {
  buildQueryFingerprint,
  createCteColumnToken,
  deduplicatePendingReads,
  hasVolatileSqlFunction,
} from "../../src/index.ts";
import type { TableOptimizerMetadata } from "../../src/index.ts";

describe("Batch & CTE Query Optimizer unit suite", () => {
  it("recognizes safe single-table SELECT shapes and rejects complex or volatile queries", () => {
    const simple = parseSimplePgSelect(
      `SELECT "organizations"."id", "organizations"."name" AS "orgName" FROM "organizations" "organizations" WHERE ("organizations"."id" = $1 AND "organizations"."active" = $2) LIMIT $3`,
      ["id-1", true, 1],
    );
    expect(simple).toEqual({
      tableName: "organizations",
      tableAlias: "organizations",
      selectAll: false,
      columns: [
        { columnName: "id", outputAlias: "id" },
        { columnName: "name", outputAlias: "orgName" },
      ],
      conjuncts: [
        {
          columnName: "id",
          operator: "=",
          paramIndices: [1],
          rawPredicate: `"organizations"."id" = $1`,
        },
        {
          columnName: "active",
          operator: "=",
          paramIndices: [2],
          rawPredicate: `"organizations"."active" = $2`,
        },
      ],
      hasLimitOne: true,
    });

    expect(
      parseSimplePgSelect(
        `SELECT * FROM deals JOIN organizations ON organizations.id = deals.org_id WHERE deals.id = $1`,
      ),
    ).toBeNull();
    expect(
      parseSimplePgSelect(`SELECT count(*) FROM deals WHERE org_id = $1`),
    ).toBeNull();
    expect(
      parseSimplePgSelect(`SELECT gen_random_uuid() FROM deals WHERE id = $1`),
    ).toBeNull();
    expect(
      parseSimplePgSelect(`SELECT id FROM deals WHERE id = $1 OR org_id = $2`),
    ).toBeNull();
  });

  it("Pass 1: deduplicates identical reads with normalized whitespace while preserving volatile queries", () => {
    expect(hasVolatileSqlFunction("SELECT random()")).toBe(true);
    expect(buildQueryFingerprint("SELECT random()", [], "object", undefined)).toBeNull();

    const entries = [
      {
        item: {
          label: "q1",
          payload: { sql: 'SELECT  "id"  FROM "orgs" WHERE "id" = $1;', params: ["a"] },
          resultMode: "object" as const,
          decodeRows: (r: readonly unknown[]) => r,
        },
        resolve: () => undefined,
        reject: () => undefined,
      },
      {
        item: {
          label: "q2",
          payload: { sql: 'SELECT "id" FROM "orgs" WHERE "id" = $1', params: ["a"] },
          resultMode: "object" as const,
          decodeRows: (r: readonly unknown[]) => r,
        },
        resolve: () => undefined,
        reject: () => undefined,
      },
    ];

    const deduped = deduplicatePendingReads(entries, true);
    expect(deduped.physicalItems).toHaveLength(1);
    expect(deduped.deduplicatedCount).toBe(1);

    // AST-driven Pass 1 deduplicates reordered WHERE clauses, IN vs = ANY, LIMIT $k(=1) vs LIMIT 1,
    // table aliases, and reversed column order!
    const semanticBatch = [
      {
        item: {
          label: "drizzle-style",
          payload: {
            sql: 'select "members"."id", "members"."email" from "members" where ("members"."org_id" = $1 and "members"."id" in ($2, $3)) limit $4',
            params: ["org-1", "m-2", "m-1", 1],
          },
          resultMode: "array" as const,
          decodeRows: (r: readonly unknown[]) => r,
        },
        resolve: () => undefined,
        reject: () => undefined,
      },
      {
        item: {
          label: "raw-aliased-reordered",
          payload: {
            sql: "SELECT m.email AS member_email, m.id FROM members AS m WHERE m.id = ANY($1) AND m.org_id = $2 LIMIT 1;",
            params: [["m-1", "m-2", "m-1"], "org-1"],
          },
          resultMode: "object" as const,
          decodeRows: (r: readonly unknown[]) => r,
        },
        resolve: () => undefined,
        reject: () => undefined,
      },
    ];

    const astDeduped = deduplicatePendingReads(
      semanticBatch,
      true,
      canonicalizePgReadPayload,
    );
    expect(astDeduped.physicalItems).toHaveLength(1);
    expect(astDeduped.deduplicatedCount).toBe(1);
  });

  it("Pass 2: rewrites guard subqueries in compilePgReadEnvelope to reuse a 1-row PK read CTE", () => {
    const schemaMeta: Record<string, TableOptimizerMetadata> = {
      members: { tableName: "members", primaryKey: ["id"] },
    };

    const envelope = compilePgReadEnvelope([
      {
        label: "guard:auth:admin",
        payload: {
          sql: 'SELECT "id" FROM "members" WHERE ("members"."id" = $1 AND "members"."role" = $2)',
          params: ["m-1", "admin"],
        },
        resultMode: "array",
        driverOptions: { singletripSchemaMetadata: schemaMeta },
        decodeRows: (r) => r.length > 0,
      },
      {
        label: "select:members",
        payload: {
          sql: 'SELECT "id", "email", "role" FROM "members" WHERE "members"."id" = $1',
          params: ["m-1"],
        },
        resultMode: "array",
        driverOptions: { singletripSchemaMetadata: schemaMeta },
        decodeRows: (r) => r,
      },
    ]);

    expect(envelope.sql).toContain('WITH "_st_shared_r1" AS');
    expect(envelope.sql).toContain(
      'SELECT 1 FROM "_st_shared_r1" WHERE "_st_shared_r1"."role" = $2',
    );
  });

  it("Pass 3: coalesces single-table PK point lookups and merges union projections", () => {
    const schemaMeta: Record<string, TableOptimizerMetadata> = {
      organizations: {
        tableName: "organizations",
        primaryKey: ["id"],
        columns: ["id", "name", "credits"],
      },
    };

    const plan = planPkPointLookupCoalescing([
      {
        label: "org-a",
        payload: {
          sql: 'SELECT "id", "name" FROM "organizations" WHERE "organizations"."id" = $1',
          params: ["org-1"],
        },
        resultMode: "array",
        driverOptions: { singletripSchemaMetadata: schemaMeta },
        decodeRows: (r) => r,
      },
      {
        label: "org-b",
        payload: {
          sql: 'SELECT "id", "credits" FROM "organizations" WHERE "organizations"."id" = $1',
          params: ["org-2"],
        },
        resultMode: "object",
        driverOptions: { singletripSchemaMetadata: schemaMeta },
        decodeRows: (r) => r,
      },
    ]);

    expect(plan).not.toBeNull();
    expect(plan?.reducedItems).toHaveLength(1);
    expect(plan?.reducedItems[0]?.payload.sql).toContain(
      'SELECT "id", "name", "credits" FROM "organizations" WHERE "organizations"."id" = ANY($1)',
    );
    expect(plan?.reducedItems[0]?.payload.sql).toContain("WITH ORDINALITY");
    expect(plan?.reducedItems[0]?.payload.params).toEqual([["org-1", "org-2"]]);
    expect(
      plan?.demultiplex([
        [
          ["ORG-2", "Second", 42, "2"],
          ["ORG-1", "First", 12, "1"],
        ],
      ]),
    ).toEqual([[["ORG-1", "First"]], [{ id: "ORG-2", credits: 42 }]]);
    expect(() => plan?.demultiplex([[["org-1", "First", 12, "0"]]])).toThrow(
      /Invalid position/u,
    );
  });

  it("Pass 3: leaves distinct keys alone when a low-level parser can rewrite ordinals", () => {
    const types = { getTypeParser: () => (text: string) => "parsed:" + text };
    const singletripSchemaMetadata = {
      samples: { tableName: "samples", primaryKey: ["id"] },
    };
    const items = [1, 2].map((id) => ({
      label: "sample",
      payload: { sql: "SELECT label FROM samples WHERE id = $1", params: [id] },
      driverOptions: { types, singletripSchemaMetadata },
      decodeRows: (rows: readonly unknown[]) => rows,
    }));
    expect(planPkPointLookupCoalescing(items)).toBeNull();
  });

  it("Pass 4: propagates composite FK tenant predicates across dependent CTE steps", () => {
    const schemaMeta: Record<string, TableOptimizerMetadata> = {
      deals: {
        tableName: "deals",
        primaryKey: ["org_id", "id"],
        uniqueColumns: [["id"]],
      },
      deal_events: {
        tableName: "deal_events",
        primaryKey: ["org_id", "id"],
        notNullColumns: ["deal_id"],
        compositeForeignKeys: [
          {
            columns: ["org_id", "deal_id"],
            referencedTable: "deals",
            referencedColumns: ["org_id", "id"],
          },
        ],
      },
    };

    const compiled = compilePgFusePlan({
      schemaMetadata: schemaMeta,
      steps: [
        {
          id: "_st_r0",
          kind: "read",
          label: "select:deals",
          payload: {
            sql: 'SELECT "id", "org_id" FROM "deals" WHERE ("deals"."org_id" = $1 AND "deals"."id" = $2)',
            params: ["org-alpha", "deal-1"],
          },
          resultMode: "array",
          hasReturning: true,
          decodeRows: (r) => r,
        },
        {
          id: "_st_r1",
          kind: "read",
          label: "select:deal_events",
          payload: {
            sql: 'SELECT "id", "event_type" FROM "deal_events" WHERE "deal_events"."deal_id" = $1',
            params: [createCteColumnToken("_st_r0", ["id"], "scalar")],
          },
          resultMode: "array",
          hasReturning: true,
          decodeRows: (r) => r,
        },
      ],
      guards: [],
      sequence: [
        { type: "step", id: "_st_r0" },
        { type: "step", id: "_st_r1" },
      ],
    });

    expect(compiled.sql).toContain('"deal_events"."org_id" = $3');
    expect(compiled.params).toEqual(["org-alpha", "deal-1", "org-alpha"]);
  });
});
