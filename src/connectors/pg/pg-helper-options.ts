import { quotePgIdent } from "./pg-fuse-guard-compiler.ts";

const utf8 = new TextEncoder();

export function ident(name: string) {
  // PostgreSQL would silently truncate longer identifiers and aliases. Two
  // distinct projections could then decode into the same result property.
  if (typeof name !== "string" || !name.length || utf8.encode(name).length > 63) {
    throw new RangeError(
      "PostgreSQL identifiers and result aliases must be 1 to 63 UTF-8 bytes.",
    );
  }
  return quotePgIdent(name);
}

export function table(source: { readonly table: string; readonly schema?: string }) {
  const schema = source.schema === undefined ? "" : ident(source.schema) + ".";
  return schema + ident(source.table);
}
