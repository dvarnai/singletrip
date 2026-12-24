import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";
import { createPgSession } from "../../src/connectors/pg/index.ts";
import {
  InteractiveTransactionForbiddenError,
  RoundTripBudgetExceededError,
  UnsupportedCapabilityError,
} from "../../src/index.ts";
import { installDrizzleHooks } from "../../src/orm/drizzle/drizzle-compatibility.ts";
import { withDrizzle } from "../../src/orm/drizzle/index.ts";
import { deals } from "../fixtures/crm-schema.ts";

function trackedSession() {
  const query = vi.fn(() => Promise.resolve({ rows: [["Renewal"]] }));
  const session = createPgSession({ client: { query } });
  return { session, query };
}

describe("Drizzle node-postgres compatibility", () => {
  it("preserves placeholder binding and row mapping, then surfaces the original budget error", async () => {
    const { session, query } = trackedSession();
    const wrapped = withDrizzle(session, { schema: { deals } });
    const prepared = wrapped.db
      .select({ name: deals.title })
      .from(deals)
      .where(eq(deals.title, sql.placeholder("name")))
      .prepare("lookup");
    await expect(prepared.execute({ name: "Renewal" })).resolves.toEqual([
      { name: "Renewal" },
    ]);
    await expect(prepared.execute({ name: "Another" })).rejects.toBeInstanceOf(
      RoundTripBudgetExceededError,
    );
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rowMode: "array", values: ["Renewal"] }),
    );
    expect(session.metrics().roundTripsUsed).toBe(1);
  });

  it("blocks interactive transactions before dispatch and preserves managed cleanup", async () => {
    const { session, query } = trackedSession();
    const close = vi.fn();
    const managed = withDrizzle({ session, close });
    const action = vi.fn(() => Promise.resolve());
    await expect(managed.session.db.transaction(action)).rejects.toBeInstanceOf(
      InteractiveTransactionForbiddenError,
    );
    expect(action).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(session.metrics().roundTripsUsed).toBe(0);
    await managed.close?.();
    expect(close).toHaveBeenCalledOnce();
  });

  it("reports incompatible database metadata and unavailable session hooks before use", () => {
    const { session, query } = trackedSession();
    const db = drizzle.mock();
    Object.defineProperty(db, "_", { value: {} });
    expect(() => installDrizzleHooks(db, session.coordinator)).toThrow(
      new UnsupportedCapabilityError("drizzle-orm/node-postgres", "db._.session"),
    );
    const missing = drizzle.mock();
    Object.defineProperty(missing._.session, "prepareQuery", { value: undefined });
    expect(() => installDrizzleHooks(missing, session.coordinator)).toThrow(
      new UnsupportedCapabilityError("drizzle-orm/node-postgres", "prepareQuery"),
    );
    const frozen = drizzle.mock();
    Object.freeze(frozen);
    expect(() => installDrizzleHooks(frozen, session.coordinator)).toThrow(
      new UnsupportedCapabilityError("drizzle-orm/node-postgres", "writable transaction"),
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("detects an incompatible prepared query when the query is built", () => {
    const { session, query } = trackedSession();
    const db = drizzle.mock();
    Object.defineProperty(db._.session, "prepareQuery", {
      value: () => ({ execute: null }),
      writable: true,
    });
    installDrizzleHooks(db, session.coordinator);
    expect(() => db.select().from(deals).prepare("missing_execute")).toThrow(
      new UnsupportedCapabilityError("drizzle-orm/node-postgres", "execute"),
    );
    expect(query).not.toHaveBeenCalled();
  });
});
