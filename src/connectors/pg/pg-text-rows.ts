import pg from "pg";
import type { PgQueryConfig } from "./types/pg-query-config.ts";

// Keep wire values undecoded until after alias remapping and PK demultiplexing.
// Even two identical SELECTs can have different getTypeParser callbacks.
class PgTextField {
  public readonly oid: number;
  public readonly text: string;

  public constructor(oid: number, text: string) {
    this.oid = oid;
    this.text = text;
  }

  public toString(): string {
    return this.text;
  }
}

export const pgTextTypes = {
  getTypeParser: (oid: number) => (text: string) => new PgTextField(oid, text),
};

// pg's declarations enumerate built-ins. PostgreSQL also returns user-defined OIDs.
const defaultParser = pg.types.getTypeParser as NonNullable<
  PgQueryConfig["types"]
>["getTypeParser"];

export function decodePgFields(
  rows: readonly unknown[],
  types: PgQueryConfig["types"],
): unknown[] {
  const parsers = new Map<number, (text: string) => unknown>();
  const decode = (field: unknown): unknown => {
    if (!(field instanceof PgTextField)) {
      return field;
    }
    let parser = parsers.get(field.oid);
    if (!parser) {
      parser = types
        ? types.getTypeParser(field.oid, "text")
        : defaultParser(field.oid, "text");
      parsers.set(field.oid, parser);
    }
    return parser(field.text);
  };
  return rows.map((row) => {
    if (Array.isArray(row)) {
      return row.map(decode);
    }
    if (typeof row !== "object" || row === null) {
      return row;
    }
    return Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, decode(value)]),
    );
  });
}

// The false join supplies an all-NULL row with the original field types. Its
// record_send header is int32 count, then (uint32 OID, int32 -1) per column.
// No user value is converted to binary. The materialized read executes once.
export function pgTextProjection(sql: string): string {
  return `(WITH "_st_rows" AS MATERIALIZED (${sql})
    SELECT json_build_object(
      'names', (SELECT ARRAY(SELECT json_object_keys(row_to_json(q.*))) FROM "_st_rows" q LIMIT 1),
      'types', (SELECT encode(record_send(ROW(m.*)), 'hex')
        FROM (VALUES (0)) seed LEFT JOIN "_st_rows" m ON false),
      'rows', ARRAY(SELECT ROW(r.*)::text FROM "_st_rows" r)
    ))`;
}

function readOids(header: string, count: number): number[] {
  if (
    header.length !== 8 + count * 16 ||
    Number.parseInt(header.slice(0, 8), 16) !== count
  ) {
    throw new Error("Invalid PostgreSQL record header.");
  }
  return Array.from({ length: count }, (_, index) => {
    const start = 8 + index * 16;
    return Number.parseInt(header.slice(start, start + 8), 16);
  });
}

// PostgreSQL record_out quotes fields containing delimiters, doubles embedded
// quotes/backslashes and distinguishes an empty quoted string from SQL NULL.
function readRecord(text: string, oids: readonly number[]): (PgTextField | null)[] {
  const fields: (PgTextField | null)[] = [];
  let pos = 1;
  for (const oid of oids) {
    const quoted = text[pos] === '"';
    let value = "";
    if (quoted) {
      pos++;
      while (pos < text.length) {
        const ch = text.charAt(pos++);
        if (ch === '"' && text[pos] !== '"') {
          break;
        }
        value += ch === '"' || ch === "\\" ? text.charAt(pos++) : ch;
      }
    } else {
      const start = pos;
      while (pos < text.length && text[pos] !== "," && text[pos] !== ")") {
        pos++;
      }
      value = text.slice(start, pos);
    }
    fields.push(quoted || value ? new PgTextField(oid, value) : null);
    if (text[pos++] !== (fields.length === oids.length ? ")" : ",")) {
      throw new Error("Invalid PostgreSQL record delimiter.");
    }
  }
  return fields;
}

export function parsePgTextRows(
  value: unknown,
  mode: "object" | "array",
): readonly unknown[] {
  const data: unknown = typeof value === "string" ? JSON.parse(value) : value;
  // A gated CTE returns [] without evaluating its projection.
  if (Array.isArray(data) && data.length === 0) {
    return [];
  }
  if (
    !data ||
    typeof data !== "object" ||
    !("rows" in data) ||
    !Array.isArray(data.rows)
  ) {
    throw new Error("Invalid PostgreSQL text envelope.");
  }
  if (data.rows.length === 0) {
    return [];
  }
  if (
    !("names" in data) ||
    !Array.isArray(data.names) ||
    !("types" in data) ||
    typeof data.types !== "string"
  ) {
    throw new Error("Missing PostgreSQL field metadata.");
  }
  const names = data.names as string[];
  const oids = readOids(data.types, names.length);
  return (data.rows as string[]).map((text) => {
    const values = readRecord(text, oids);
    return mode === "array"
      ? values
      : Object.fromEntries(names.map((key, index) => [key, values[index]]));
  });
}
