import { quotePgIdent } from "./pg-fuse-guard-compiler.ts";
import type { PgProcedureOptions } from "./types/pg-procedure-options.ts";
import type { PgQueryConfig } from "./types/pg-query-config.ts";

function identifier(value: string) {
  if (
    typeof value !== "string" ||
    !value.length ||
    new TextEncoder().encode(value).length > 63
  ) {
    throw new RangeError("Procedure and schema names must be 1 to 63 UTF-8 bytes.");
  }
  return quotePgIdent(value);
}

/** Call a separately deployed PostgreSQL procedure as one standalone write.
 * Use fixed application-owned identifiers and a procedure audited for this role. */
export function pgProcedure(options: PgProcedureOptions): PgQueryConfig {
  const values = options.values ?? [];
  if (!Array.isArray(values) || values.length > 100) {
    throw new RangeError("A procedure accepts at most 100 positional arguments.");
  }
  const slots = Array.from(
    { length: values.length },
    (_, index) => "$" + String(index + 1),
  );
  const name = identifier(options.schema) + "." + identifier(options.name);
  return {
    text: "CALL " + name + "(" + slots.join(", ") + ")",
    values: Array.from<unknown>(values),
  };
}
