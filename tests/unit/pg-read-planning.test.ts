import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyPgStatement,
  createPgSession,
  planReadEnvelopeGuardReuse,
  summarizePgLabel,
} from "../../src/connectors/pg/index.ts";
import * as rewriter from "../../src/connectors/pg/pg-parameter-rewriter.ts";
import * as parser from "../../src/connectors/pg/pg-simple-select-parser.ts";
import * as scanner from "../../src/connectors/pg/pg-sql-scanner.ts";
import {
  hasVolatileSqlFunction,
  InteractiveTransactionForbiddenError,
} from "../../src/index.ts";
import type { ReadBatchItem } from "../../src/index.ts";

const member: ReadBatchItem = {
  label: "select:members",
  payload: {
    sql: "SELECT id, role AS member_role FROM members WHERE id = $1 LIMIT 1",
    params: ["m-1"],
  },
  decodeRows: (rows) => rows,
};

const guard: ReadBatchItem = {
  label: "guard:admin",
  payload: {
    sql: "SELECT 1 FROM members WHERE id = $1 AND role = $2",
    params: ["m-1", "admin"],
  },
  decodeRows: (rows) => rows,
};

describe("PostgreSQL read planning", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("avoids parsing candidates for guard reuse in an ordinary read batch", () => {
    const parse = vi.spyOn(parser, "parseOptimizablePgSelect");
    const other = { ...member, payload: { ...member.payload, params: ["m-2"] } };
    expect(planReadEnvelopeGuardReuse([member, other])).toBeNull();
    expect(parse).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "preserves residual checks with guard first %s",
    (guardFirst) => {
      const items = guardFirst ? [guard, member] : [member, guard];
      expect(planReadEnvelopeGuardReuse(items)).toBeNull();
      const plan = planReadEnvelopeGuardReuse(
        items.map((item) => ({
          ...item,
          driverOptions: {
            singletripSchemaMetadata: {
              members: { tableName: "members", primaryKey: ["id"] },
            },
          },
        })),
      );
      const readIndex = items.indexOf(member);
      const cteName = plan?.sharedReadIndices.get(readIndex);
      expect(cteName).toBeDefined();
      expect(plan?.guardRewrites.get(items.indexOf(guard))).toEqual({
        cteName,
        residualPredicates: [
          { outputAlias: "member_role", operator: "=", paramValue: "admin" },
        ],
      });
    },
  );

  it("requires the key metadata to describe the actual queried table", () => {
    const wrongKey = { tableName: "other", primaryKey: ["id"] };
    expect(
      planReadEnvelopeGuardReuse([
        { ...guard, driverOptions: { singletripSchemaMetadata: { members: wrongKey } } },
        member,
      ]),
    ).toBeNull();
  });

  it("can reuse a limited read without metadata when every predicate matches", () => {
    const exists = {
      ...guard,
      payload: { sql: "SELECT 1 FROM members WHERE id=$1", params: ["m-1"] },
    };
    expect(
      planReadEnvelopeGuardReuse([exists, member])?.guardRewrites.get(0)
        ?.residualPredicates,
    ).toEqual([]);
  });

  it("skips volatility tokenization when a function call is impossible", () => {
    const scan = vi.spyOn(scanner, "scanQuotedOrCommentToken");
    expect(hasVolatileSqlFunction(member.payload.sql)).toBe(false);
    expect(scan).not.toHaveBeenCalled();
    expect(hasVolatileSqlFunction("SELECT random /* comment */ ()")).toBe(true);
    expect(hasVolatileSqlFunction("SELECT 'random()' /* nextval() */")).toBe(false);
  });

  it("classifies and labels a proxied read using one pass over literals and comments", async () => {
    const text = `/* BEGIN */ SELECT 'FROM ignored' AS note
      FROM "members" WHERE id = $1`;
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const session = createPgSession({ client: { query } });
    const strip = vi.spyOn(rewriter, "stripPgCommentsAndLiterals");
    await session.db.query(text, ["m-1"]);
    expect(strip).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ text, values: ["m-1"] }),
    );
    expect(session.metrics().history[0]?.labels).toEqual(["select:members"]);
    expect(classifyPgStatement(text)).toBe("read");
    expect(summarizePgLabel(text)).toBe("select:members");
  });

  it("still rejects transaction control before dispatch", async () => {
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const session = createPgSession({ client: { query } });
    await expect(
      session.db.query("/* SELECT */ START TRANSACTION"),
    ).rejects.toBeInstanceOf(InteractiveTransactionForbiddenError);
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
  });
});
