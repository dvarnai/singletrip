import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { MutationGuardSpec } from "../../core/types/mutation-guard-spec.ts";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import { addPgParameters } from "./pg-independent-writes.ts";
import { PgWriteTokens } from "./pg-write-tokens.ts";

const forbidden = new Set([
  "with",
  "into",
  "insert",
  "update",
  "delete",
  "merge",
  "call",
  "for",
  "lock",
]);
const sessionEffects = new Set([
  "set_config",
  "pg_notify",
  "nextval",
  "setval",
  "pg_cancel_backend",
  "pg_terminate_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "pg_logical_emit_message",
]);
const utf8 = new TextEncoder();

function invalidSelect(reason: string): never {
  throw new UnsupportedCapabilityError(
    "postgresql",
    "automatic context guards — " + reason,
  );
}

function identifier(token: string): string {
  if (!/^["a-z_]/u.test(token)) {
    return "";
  }
  const name = token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token;
  if (!name.length || utf8.encode(name).length > 63) {
    invalidSelect("expected identifiers of 1–63 UTF-8 bytes");
  }
  return name.toLowerCase();
}

export function assertPgGuardCount(count: number): void {
  // The result envelope passes one argument per guard to json_build_array.
  if (count < 1 || count > 100) {
    invalidSelect("expected between 1 and 100 guards");
  }
}

// These are trusted application SELECTs. Enforce statement boundaries, bind
// ranges and known unsupported effects without claiming user functions are pure.
export function assertPgAutomaticSelect(
  query: CompiledQueryPayload,
  mode: "guarded-read" | "guarded-write",
): void {
  const read = mode === "guarded-read";
  const tokens = new PgWriteTokens(query, read ? "guarded-select" : undefined);
  if (!tokens.take("select") || !tokens.current || tokens.current === ";") {
    invalidSelect("expected one non-locking SELECT");
  }
  const closers: string[] = [];
  let name = "";
  while (tokens.current && tokens.current !== ";") {
    const token = tokens.current;
    if (forbidden.has(token) || /^"?_st_/iu.test(token)) {
      invalidSelect("expected one non-locking SELECT without reserved _st_ identifiers");
    }
    if (token === "(") {
      if (sessionEffects.has(name) || /^pg_(?:try_)?advisory_/u.test(name)) {
        invalidSelect("session-changing functions are unsupported in guarded reads");
      }
      closers.push(")");
    } else if (token === "[") {
      closers.push("]");
    } else if ((token === ")" || token === "]") && closers.pop() !== token) {
      invalidSelect("unbalanced parentheses or brackets");
    }
    if (read) {
      name = identifier(token);
    }
    tokens.take(token);
  }
  if (closers.length !== 0) {
    invalidSelect("unbalanced parentheses or brackets");
  }
  tokens.finish();
}

/** Validate every original query before deduplication or PK coalescing. */
export function assertPgGuardedReads(
  guards: readonly MutationGuardSpec[],
  items: readonly ReadBatchItem[],
): void {
  assertPgGuardCount(guards.length);
  // Two of the 1,664 target-list entries carry status and guard results.
  if (!items.length || items.length > 1_662) {
    invalidSelect("expected between 1 and 1662 guarded reads");
  }
  let total = 0;
  for (const { query } of guards) {
    total = addPgParameters(total, query.params);
    assertPgAutomaticSelect(query, "guarded-read");
  }
  for (const { payload } of items) {
    total = addPgParameters(total, payload.params);
    assertPgAutomaticSelect(payload, "guarded-read");
  }
}
