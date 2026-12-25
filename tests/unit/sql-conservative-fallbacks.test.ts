import { describe, expect, it } from "vitest";
import {
  compilePgReadEnvelope,
  injectPgWriteGuardPredicate,
  parseSimplePgSelect,
  planPkPointLookupCoalescing,
  planReadEnvelopeGuardReuse,
  propagateCompositeKeyPredicates,
} from "../../src/connectors/pg/index.ts";
import {
  UnsupportedCapabilityError,
  buildQueryFingerprint,
  createCteColumnToken,
  deduplicatePendingReads,
  hasVolatileSqlFunction,
  normalizeSqlForFingerprint,
} from "../../src/index.ts";
import type { TableOptimizerMetadata } from "../../src/index.ts";

describe("Conservative SQL Fallbacks: Parser, Pass 1-4 Optimizers, & Write-Guard Injector", () => {
  describe("parseSimplePgSelect conservative bail-outs", () => {
    it("bails out (returns null) on every non-trivial SQL clause or keyword", () => {
      const unsafeQueries = [
        'SELECT DISTINCT "id" FROM "members" WHERE "id" = $1',
        'SELECT "id" FROM "members" WHERE "id" = $1 FOR UPDATE',
        'SELECT "id" FROM "members" WHERE "id" = $1 FOR SHARE',
        'SELECT "id" FROM ONLY "members" WHERE "id" = $1',
        'SELECT "id" FROM "members" TABLESAMPLE BERNOULLI (10)',
        'SELECT "id" FROM "members" FETCH FIRST 1 ROWS ONLY',
        'SELECT "id" INTO "tmp_members" FROM "members" WHERE "id" = $1',
        'SELECT "id" FROM "members" GROUP BY "id"',
        'SELECT "id" FROM "members" HAVING count(*) > 1',
        'SELECT "id" FROM "members" ORDER BY "id" DESC LIMIT 1',
        'SELECT "id" FROM "members" LIMIT 1 OFFSET 1',
        'SELECT "id" FROM "members" UNION SELECT "id" FROM "admins"',
        'SELECT "id", row_number() OVER () FROM "members"',
        'SELECT "a"."id" FROM "members" "a", "organizations" "b"',
        'SELECT "sub"."id" FROM (SELECT "id" FROM "members") AS "sub"',
        'SELECT LOWER("email") FROM "members" WHERE "id" = $1',
        'SELECT "credits"::text FROM "organizations" WHERE "id" = $1',
        'SELECT "credits" + 1 FROM "organizations" WHERE "id" = $1',
        'SELECT "id" FROM "members" WHERE "id" = $1 OR "email" = $2',
        'SELECT "id" FROM "members" WHERE "id" = $1::uuid',
        'SELECT "id" FROM "members" WHERE "email" IS NULL',
        'SELECT "id" FROM "members" WHERE "credits" > $1',
        'SELECT "id" FROM "members" LIMIT 0',
        'SELECT "id" FROM "members" LIMIT 2',
      ];

      for (const sql of unsafeQueries) {
        expect(parseSimplePgSelect(sql, ["p1", "p2"])).toBeNull();
      }
    });

    it("bails out on mismatched table alias qualifiers, duplicate output aliases, and out-of-range $k params", () => {
      expect(
        parseSimplePgSelect(
          'SELECT "wrong"."id" FROM "members" AS "m" WHERE "m"."id" = $1',
          ["m-1"],
        ),
      ).toBeNull();
      expect(
        parseSimplePgSelect(
          'SELECT "wrong".* FROM "members" AS "m" WHERE "m"."id" = $1',
          ["m-1"],
        ),
      ).toBeNull();
      expect(
        parseSimplePgSelect(
          'SELECT "m"."id" FROM "members" AS "m" WHERE "wrong"."id" = $1',
          ["m-1"],
        ),
      ).toBeNull();

      // Duplicate output alias could clobber object-mode column keys
      expect(
        parseSimplePgSelect(
          'SELECT "id" AS "dup", "email" AS "dup" FROM "members" WHERE "id" = $1',
          ["m-1"],
        ),
      ).toBeNull();

      // Out-of-bounds parameter index ($2 with only 1 param, or $0)
      expect(
        parseSimplePgSelect('SELECT "id" FROM "members" WHERE "id" = $2', ["m-1"]),
      ).toBeNull();
      expect(
        parseSimplePgSelect('SELECT "id" FROM "members" WHERE "id" = $0', ["m-1"]),
      ).toBeNull();
      expect(
        parseSimplePgSelect('SELECT "id" FROM "members" WHERE "id" = $1 LIMIT $2', [
          "m-1",
          5,
        ]),
      ).toBeNull();
    });

    it("parses schema-qualified tables, escaped identifier quotes, nested comments, and IN / = ANY predicates", () => {
      const parsed = parseSimplePgSelect(
        `/* /* nested JOIN DISTINCT comment */ */
         -- another OR GROUP BY comment with don't apostrophe
         SELECT "m"."id", "m"."weird""col" AS "clean_col"
         FROM "public"."members" AS "m"
         WHERE ((("m"."id" = ANY($1::uuid[]))) AND ("m"."role" IN ($2, $3)))
         LIMIT 1;`,
        [["m-1"], "admin", "owner"],
      );

      expect(parsed).toEqual({
        tableName: "members",
        tableAlias: "m",
        selectAll: false,
        columns: [
          { columnName: "id", outputAlias: "id" },
          { columnName: 'weird"col', outputAlias: "clean_col" },
        ],
        conjuncts: [
          {
            columnName: "id",
            operator: "ANY",
            paramIndices: [1],
            rawPredicate: '"m"."id" = ANY($1::uuid[])',
          },
          {
            columnName: "role",
            operator: "IN",
            paramIndices: [2, 3],
            rawPredicate: '"m"."role" IN ($2, $3)',
          },
        ],
        hasLimitOne: true,
      });
    });
  });

  describe("Pass 1: Volatility, SQL comment/literal normalization, & parameter fingerprinting", () => {
    it("detects volatile and side-effecting PG functions while ignoring matches inside literals and comments", () => {
      const volatileSqls = [
        "SELECT random()",
        "SELECT gen_random_uuid()",
        "SELECT uuid_generate_v7()",
        "SELECT nextval('org_seq')",
        "SELECT setval('org_seq', 10)",
        "SELECT currval('org_seq')",
        "SELECT lastval()",
        "SELECT clock_timestamp()",
        "SELECT txid_current()",
        "SELECT pg_current_xact_id()",
        "SELECT pg_sleep(0.01)",
        "SELECT pg_advisory_lock(42)",
        "SELECT pg_try_advisory_xact_lock(42)",
        "SELECT pg_advisory_unlock_all()",
        "SELECT pg_notify('events', 'ping')",
        "SELECT set_config('app.tenant', 'org-1', true)",
        "SELECT lo_unlink(123)",
      ];

      for (const sql of volatileSqls) {
        expect(hasVolatileSqlFunction(sql)).toBe(true);
        expect(buildQueryFingerprint(sql, [], "object", undefined)).toBeNull();
      }

      // Literal strings, dollar-quotes, E-quotes, and comments containing volatile names are SAFE!
      const safeWithLiteralMentions = `
        -- don't trigger on random() or pg_advisory_lock(1) in a comment!
        /* /* nested gen_random_uuid() */ */
        SELECT "id" FROM "notes"
        WHERE "body" = 'call random() and pg_notify()'
          AND "raw" = E'escaped \\' random() \\' quote'
          AND "script" = $tag$ SELECT clock_timestamp(); $tag$
      `;
      expect(hasVolatileSqlFunction(safeWithLiteralMentions)).toBe(false);
      expect(
        buildQueryFingerprint(safeWithLiteralMentions, [], "object", undefined),
      ).not.toBeNull();
    });

    it("normalizes comments and whitespace without altering string literals or dollar-quoted blocks", () => {
      const q1 = `
        -- leading comment with 'apostrophe'
        SELECT   "id",   'a   b' AS "txt", $$x   y$$ AS "dq"
        FROM /* inline /* nested */ comment */ "organizations"
        WHERE "id" = $1 ; ;
      `;
      const q2 = `SELECT "id", 'a   b' AS "txt", $$x   y$$ AS "dq" FROM "organizations" WHERE "id" = $1`;
      const qDifferentLiteral = `SELECT "id", 'a b' AS "txt", $$x   y$$ AS "dq" FROM "organizations" WHERE "id" = $1`;

      expect(normalizeSqlForFingerprint(q1)).toBe(normalizeSqlForFingerprint(q2));
      expect(normalizeSqlForFingerprint(q1)).not.toBe(
        normalizeSqlForFingerprint(qDifferentLiteral),
      );
    });

    it("distinguishes tricky JS primitive types and bails out safely (null) on circular or class instances", () => {
      const sql = 'SELECT * FROM "t" WHERE "x" = $1';
      const fp = (
        param: unknown,
        mode: "array" | "object" = "object",
        customTypes = false,
      ) => buildQueryFingerprint(sql, [param], mode, undefined, customTypes);

      // Must NEVER collide:
      expect(fp(0)).not.toBe(fp(-0));
      expect(fp(Number.NaN)).not.toBe(fp(0));
      expect(fp(Number.NaN)).toBe(fp(Number.NaN));
      expect(fp(1)).not.toBe(fp(1n));
      expect(fp(1)).not.toBe(fp("1"));
      expect(fp(null)).not.toBe(fp(undefined));
      expect(fp(true)).not.toBe(fp(1));
      expect(fp(new Date(1000))).toBe(fp(new Date(1000)));
      expect(fp(new Date(1000))).not.toBe(fp(new Date(2000)));
      expect(fp(new Date("invalid"))).toBe(fp(new Date("invalid")));
      expect(fp(new Uint8Array([1, 2, 15]))).toBe(fp(new Uint8Array([1, 2, 15])));
      expect(fp(new Uint8Array([1, 2]))).not.toBe(fp(new Uint8Array([1, 3])));
      expect(fp({ a: 1, b: [true, 2n] })).toBe(fp({ b: [true, 2n], a: 1 }));
      expect(fp("x", "array", false)).not.toBe(fp("x", "object", false));
      expect(fp("x", "array", false)).not.toBe(fp("x", "array", true));

      // Circular object -> returns null conservatively instead of throwing RangeError!
      const circular: Record<string, unknown> = { a: 1 };
      circular.self = circular;
      expect(fp(circular)).toBeNull();

      // Custom class instances / RegExp / Symbol / Function -> returns null conservatively
      expect(fp(/abc/u)).toBeNull();
      expect(fp(new Map([["a", 1]]))).toBeNull();
      expect(fp(Symbol("sym"))).toBeNull();
      expect(fp(() => 1)).toBeNull();

      // Deduplicating circular params executes both physically rather than crashing
      const deduped = deduplicatePendingReads(
        [
          {
            item: {
              label: "c1",
              payload: { sql, params: [circular] },
              decodeRows: (r) => r,
            },
            resolve: () => undefined,
            reject: () => undefined,
          },
          {
            item: {
              label: "c2",
              payload: { sql, params: [circular] },
              decodeRows: (r) => r,
            },
            resolve: () => undefined,
            reject: () => undefined,
          },
        ],
        true,
      );
      expect(deduped.physicalItems).toHaveLength(2);
      expect(deduped.deduplicatedCount).toBe(0);
    });
  });

  describe("Pass 2: Guard-from-Read conservative fallbacks", () => {
    const compositePkMeta: Record<string, TableOptimizerMetadata> = {
      members: { tableName: "members", primaryKey: ["org_id", "id"] },
    };

    it("bails out when read is not bounded to <= 1 row (partial composite PK without LIMIT 1)", () => {
      const plan = planReadEnvelopeGuardReuse([
        {
          label: "guard:org",
          payload: {
            sql: 'SELECT 1 FROM "members" WHERE "org_id" = $1 AND "role" = $2',
            params: ["org-1", "admin"],
          },
          driverOptions: { singletripSchemaMetadata: compositePkMeta },
          decodeRows: (r) => r,
        },
        {
          label: "select:members",
          payload: {
            sql: 'SELECT "id", "org_id", "role" FROM "members" WHERE "org_id" = $1',
            params: ["org-1"],
          },
          driverOptions: { singletripSchemaMetadata: compositePkMeta },
          decodeRows: (r) => r,
        },
      ]);
      expect(plan).toBeNull();
    });

    it("bails out when residual guard column is missing from read projection or params are null/NaN", () => {
      const singlePkMeta: Record<string, TableOptimizerMetadata> = {
        members: { tableName: "members", primaryKey: ["id"] },
      };

      // Missing "role" in read projection
      expect(
        planReadEnvelopeGuardReuse([
          {
            label: "guard:role",
            payload: {
              sql: 'SELECT 1 FROM "members" WHERE "id" = $1 AND "role" = $2',
              params: ["m-1", "admin"],
            },
            driverOptions: { singletripSchemaMetadata: singlePkMeta },
            decodeRows: (r) => r,
          },
          {
            label: "select:member",
            payload: {
              sql: 'SELECT "id", "email" FROM "members" WHERE "id" = $1',
              params: ["m-1"],
            },
            driverOptions: { singletripSchemaMetadata: singlePkMeta },
            decodeRows: (r) => r,
          },
        ]),
      ).toBeNull();

      // Null parameter (SQL 3-valued UNKNOWN logic must never be short-circuited carelessly)
      expect(
        planReadEnvelopeGuardReuse([
          {
            label: "guard:null",
            payload: {
              sql: 'SELECT 1 FROM "members" WHERE "id" = $1 AND "role" = $2',
              params: ["m-1", null],
            },
            driverOptions: { singletripSchemaMetadata: singlePkMeta },
            decodeRows: (r) => r,
          },
          {
            label: "select:member",
            payload: {
              sql: 'SELECT "id", "role" FROM "members" WHERE "id" = $1',
              params: ["m-1"],
            },
            driverOptions: { singletripSchemaMetadata: singlePkMeta },
            decodeRows: (r) => r,
          },
        ]),
      ).toBeNull();
    });

    it("rewrites guard residual predicate using read's output column alias", () => {
      const envelope = compilePgReadEnvelope([
        {
          label: "guard:aliased",
          driverOptions: {
            singletripSchemaMetadata: {
              members: { tableName: "members", primaryKey: ["id"] },
            },
          },
          payload: {
            sql: 'SELECT 1 FROM "members" WHERE "id" = $1 AND "role" = $2',
            params: ["m-1", "admin"],
          },
          decodeRows: (r) => r,
        },
        {
          label: "select:aliased",
          payload: {
            sql: 'SELECT "id", "role" AS "memberRole" FROM "members" WHERE "id" = $1 LIMIT 1',
            params: ["m-1"],
          },
          decodeRows: (r) => r,
        },
      ]);

      expect(envelope.sql).toContain(
        'SELECT 1 FROM "_st_shared_r1" WHERE "_st_shared_r1"."memberRole" = $2',
      );
      expect(envelope.params).toEqual(["m-1", "admin"]);
    });
  });

  describe("Pass 3: PK Coalescing conservative fallbacks & demultiplexing", () => {
    it("bails out on composite PK tables, unknown SELECT * columns, and mixed JS param types", () => {
      const meta: Record<string, TableOptimizerMetadata> = {
        composite_deals: { tableName: "composite_deals", primaryKey: ["org_id", "id"] },
        unknown_cols: { tableName: "unknown_cols", primaryKey: ["id"] },
        typed_ids: { tableName: "typed_ids", primaryKey: ["id"], columns: ["id", "val"] },
      };

      // Composite PK -> null
      expect(
        planPkPointLookupCoalescing([
          {
            label: "d1",
            payload: {
              sql: 'SELECT "id" FROM "composite_deals" WHERE "id" = $1',
              params: ["1"],
            },
            driverOptions: { singletripSchemaMetadata: meta },
            decodeRows: (r) => r,
          },
          {
            label: "d2",
            payload: {
              sql: 'SELECT "id" FROM "composite_deals" WHERE "id" = $1',
              params: ["2"],
            },
            driverOptions: { singletripSchemaMetadata: meta },
            decodeRows: (r) => r,
          },
        ]),
      ).toBeNull();

      // SELECT * without columns metadata -> null
      expect(
        planPkPointLookupCoalescing([
          {
            label: "u1",
            payload: {
              sql: 'SELECT * FROM "unknown_cols" WHERE "id" = $1',
              params: ["1"],
            },
            driverOptions: { singletripSchemaMetadata: meta },
            decodeRows: (r) => r,
          },
          {
            label: "u2",
            payload: {
              sql: 'SELECT * FROM "unknown_cols" WHERE "id" = $1',
              params: ["2"],
            },
            driverOptions: { singletripSchemaMetadata: meta },
            decodeRows: (r) => r,
          },
        ]),
      ).toBeNull();

      // Mixed JS param types (number 1 vs string "2") -> kept in separate buckets, neither has >= 2
      expect(
        planPkPointLookupCoalescing([
          {
            label: "t1",
            payload: { sql: 'SELECT "id" FROM "typed_ids" WHERE "id" = $1', params: [1] },
            driverOptions: { singletripSchemaMetadata: meta },
            decodeRows: (r) => r,
          },
          {
            label: "t2",
            payload: {
              sql: 'SELECT "id" FROM "typed_ids" WHERE "id" = $1',
              params: ["2"],
            },
            driverOptions: { singletripSchemaMetadata: meta },
            decodeRows: (r) => r,
          },
        ]),
      ).toBeNull();
    });

    it("merges same-PK different-projection lookups, preserves passthrough queries in exact order, and marks mixed decoders for JSON envelope", () => {
      const meta: Record<string, TableOptimizerMetadata> = {
        orgs: {
          tableName: "orgs",
          primaryKey: ["id"],
          columns: ["id", "name", "credits"],
        },
      };
      const fakeDrizzleTypes = { getTypeParser: () => (v: string) => v };

      const plan = planPkPointLookupCoalescing([
        {
          label: "passthrough-agg",
          payload: { sql: 'SELECT count(*) FROM "orgs"', params: [] },
          resultMode: "object",
          driverOptions: { singletripSchemaMetadata: meta },
          decodeRows: (r) => r,
        },
        {
          label: "drizzle-org-1",
          payload: {
            sql: 'SELECT "name" FROM "orgs" WHERE "id" = $1',
            params: ["org-1"],
          },
          resultMode: "array",
          driverOptions: { singletripSchemaMetadata: meta, types: fakeDrizzleTypes },
          decodeRows: (r) => r,
        },
        {
          label: "kysely-org-1-different-cols",
          payload: {
            sql: 'SELECT "credits" AS "orgCredits" FROM "orgs" WHERE "id" = $1',
            params: ["org-1"],
          },
          resultMode: "object",
          driverOptions: { singletripSchemaMetadata: meta },
          decodeRows: (r) => r,
        },
      ]);

      expect(plan).not.toBeNull();
      expect(plan?.reducedItems).toHaveLength(2);
      // Same PK ("org-1") with 2 projections uses `= $1` (not `= ANY`) with unioned columns:
      expect(plan?.reducedItems[0]?.payload.sql).toBe(
        'SELECT "id", "name", "credits" FROM "orgs" WHERE "orgs"."id" = $1',
      );
      expect(plan?.reducedItems[0]?.driverOptions?.singletripForceJsonEnvelope).toBe(
        true,
      );
      expect(plan?.reducedItems[0]?.driverOptions?.types).toBeUndefined();

      const demuxed = plan?.demultiplex([[["org-1", "Acme", 42]], [{ count: 1 }]]);
      expect(demuxed?.[0]).toEqual([{ count: 1 }]);
      expect(demuxed?.[1]).toEqual([["Acme"]]);
      expect(plan?.savedPhysicalQueries).toBe(1);
      expect(demuxed?.[2]).toEqual([{ orgCredits: 42 }]);
    });
  });

  describe("Pass 4 & Write-Guard Injector edge cases", () => {
    it("pushes before LIMIT 1 on aliased reads and leaves writes unchanged", () => {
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

      const steps = propagateCompositeKeyPredicates(
        [
          {
            id: "_st_r0",
            kind: "read",
            label: "read-deal",
            payload: {
              sql: 'SELECT "id", "org_id" FROM "deals" WHERE "org_id" = $1 AND "id" = $2 LIMIT 1',
              params: ["org-9", "deal-7"],
            },
            resultMode: "object",
            hasReturning: true,
            decodeRows: (r) => r,
          },
          {
            id: "_st_r1",
            kind: "read",
            label: "read-event",
            payload: {
              sql: 'SELECT "e"."id" FROM "deal_events" AS "e" WHERE "e"."deal_id" = $1 LIMIT 1;',
              params: [createCteColumnToken("_st_r0", ["id"], "scalar")],
            },
            resultMode: "object",
            hasReturning: true,
            decodeRows: (r) => r,
          },
          {
            id: "_st_w0",
            kind: "write",
            label: "update-event",
            payload: {
              sql: `UPDATE "deal_events" AS "ev" SET "note" = 'mentions "org_id" in literal' WHERE "ev"."deal_id" = $1 RETURNING "ev"."id"`,
              params: [createCteColumnToken("_st_r0", ["id"], "scalar")],
            },
            resultMode: "object",
            hasReturning: true,
            decodeRows: (r) => r,
          },
        ],
        schemaMeta,
        undefined,
        true,
      );

      // Inserted BEFORE `LIMIT 1` using alias `"e"`!
      expect(steps[1]?.payload.sql).toBe(
        'SELECT "e"."id" FROM "deal_events" AS "e" WHERE "e"."deal_id" = $1 AND "e"."org_id" = $2 LIMIT 1;',
      );
      expect(steps[1]?.payload.params[1]).toBe("org-9");

      expect(steps[2]?.payload.sql).toBe(
        `UPDATE "deal_events" AS "ev" SET "note" = 'mentions "org_id" in literal' WHERE "ev"."deal_id" = $1 RETURNING "ev"."id"`,
      );
      expect(steps[2]?.payload.params).toHaveLength(1);
    });

    it("injects write guards safely across DEFAULT VALUES, all-DEFAULT tuples, multi-row VALUES, complex INSERT...SELECT, and tricky literals", () => {
      const guard = '(SELECT "all_passed" FROM "_st_guard_summary")';

      expect(
        injectPgWriteGuardPredicate(
          'INSERT INTO "audit_logs" DEFAULT VALUES RETURNING "id";',
          guard,
        ),
      ).toBe(`INSERT INTO "audit_logs" SELECT WHERE ${guard} RETURNING "id"`);

      expect(
        injectPgWriteGuardPredicate(
          'INSERT INTO "audit_logs" ("id", "created_at") VALUES (DEFAULT, default) RETURNING "id"',
          guard,
        ),
      ).toBe(`INSERT INTO "audit_logs" SELECT WHERE ${guard} RETURNING "id"`);

      // Multi-row VALUES mixing DEFAULT and explicit value in same column throws rather than inserting NULL!
      expect(() =>
        injectPgWriteGuardPredicate(
          'INSERT INTO "items" ("id", "name") VALUES (DEFAULT, $1), ($2, $3)',
          guard,
        ),
      ).toThrow(UnsupportedCapabilityError);

      // Multi-row VALUES with consistent columns becomes UNION ALL
      expect(
        injectPgWriteGuardPredicate(
          'INSERT INTO "items" ("id", "name") VALUES ($1, \'VALUES RETURNING\'), ($2, $$WHERE ON$$) ON CONFLICT ("id") DO NOTHING RETURNING "id"',
          guard,
        ),
      ).toBe(
        `INSERT INTO "items" ("id", "name") SELECT $1, 'VALUES RETURNING' WHERE ${guard} UNION ALL SELECT $2, $$WHERE ON$$ WHERE ${guard} ON CONFLICT ("id") DO NOTHING RETURNING "id"`,
      );

      // INSERT ... SELECT with GROUP BY / ORDER BY / LIMIT / ON CONFLICT
      expect(
        injectPgWriteGuardPredicate(
          'INSERT INTO "rollups" ("org_id", "total") SELECT "org_id", count(*) FROM "deals" GROUP BY "org_id" ORDER BY count(*) DESC LIMIT 10 ON CONFLICT ("org_id") DO UPDATE SET "total" = EXCLUDED."total" RETURNING *',
          guard,
        ),
      ).toBe(
        `INSERT INTO "rollups" ("org_id", "total") SELECT * FROM (SELECT "org_id", count(*) FROM "deals" GROUP BY "org_id" ORDER BY count(*) DESC LIMIT 10) AS "_st_ins_src" WHERE ${guard} ON CONFLICT ("org_id") DO UPDATE SET "total" = EXCLUDED."total" RETURNING *`,
      );
    });
  });
});
