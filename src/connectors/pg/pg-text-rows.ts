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

// Preserve SQL aliases as own properties, even if they name the legacy
// prototype setter. Hot-path columns need no entry tuples or descriptors.
function setColumn(row: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(row, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    row[key] = value;
  }
}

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
    const decoded: Record<string, unknown> = {};
    for (const key of Object.keys(row)) {
      setColumn(decoded, key, decode((row as Record<string, unknown>)[key]));
    }
    return decoded;
  });
}

// The false join supplies an all-NULL row with the original field types. Its
// record_send header is int32 count, then (uint32 OID, int32 -1) per column.
// No user value is converted to binary. The materialized read executes once.
export function pgTextProjection(
  sql: string,
  format: "json" | "records" = "json",
): string {
  const prefix = `(WITH "_st_rows" AS MATERIALIZED (${sql})
    SELECT json_build_object(
      'names', (SELECT ARRAY(SELECT json_object_keys(row_to_json(q.*))) FROM "_st_rows" q LIMIT 1),
      'types', (SELECT encode(record_send(ROW(m.*)), 'hex')
        FROM (VALUES (0)) seed LEFT JOIN "_st_rows" m ON false)`;
  // A read cell can carry native record text directly. JSON escapes newlines
  // in the field names so only the first newline separates metadata from rows.
  // The mutation and fused plans still need JSON cells for their CASE branches.
  if (format === "records") {
    return `${prefix})::text || chr(10) || coalesce(string_agg(ROW(r.*)::text, ''), '')
      FROM "_st_rows" r)`;
  }
  return `${prefix}, 'rows', ARRAY(SELECT ROW(r.*)::text FROM "_st_rows" r)))`;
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

// PostgreSQL record_out quotes fields containing delimiters and doubles
// embedded quotes and backslashes. Never split the input on a row delimiter.
class RecordReader {
  private pos: number;
  private readonly text: string;
  private readonly delimiter = /[,)]/gu;
  private readonly escape = /["\\]/gu;

  public constructor(text: string, start = 0) {
    this.text = text;
    this.pos = start;
  }

  public get done(): boolean {
    return this.pos === this.text.length;
  }

  private expect(ch: string): void {
    if (this.text[this.pos++] !== ch) {
      throw new Error("Invalid PostgreSQL record delimiter.");
    }
  }

  private quoted(): string {
    let value = "";
    this.pos++;
    this.escape.lastIndex = this.pos;
    while (this.escape.test(this.text)) {
      const after = this.escape.lastIndex;
      value += this.text.slice(this.pos, after - 1);
      const ch = this.text.charAt(after - 1);
      if (ch === '"' && this.text[after] !== '"') {
        this.pos = after;
        return value;
      }
      if (this.text[after] !== ch) {
        break;
      }
      value += ch;
      this.pos = after + 1;
      this.escape.lastIndex = this.pos;
    }
    throw new Error("Invalid quoted PostgreSQL field.");
  }

  private field(oid: number): PgTextField | null {
    if (this.text[this.pos] === '"') {
      return new PgTextField(oid, this.quoted());
    }
    const start = this.pos;
    this.delimiter.lastIndex = start;
    if (!this.delimiter.test(this.text)) {
      throw new Error("Unterminated PostgreSQL record.");
    }
    this.pos = this.delimiter.lastIndex - 1;
    return start === this.pos
      ? null
      : new PgTextField(oid, this.text.slice(start, this.pos));
  }

  public row(
    names: readonly string[],
    oids: readonly number[],
    mode: "object" | "array",
  ): unknown {
    this.expect("(");
    const row: Record<string, unknown> | unknown[] = mode === "array" ? [] : {};
    for (let i = 0; i < oids.length; i++) {
      if (i !== 0) {
        this.expect(",");
      }
      const oid = oids[i];
      const name = names[i];
      if (oid === undefined || name === undefined) {
        throw new Error("Missing PostgreSQL field metadata.");
      }
      const value = this.field(oid);
      if (Array.isArray(row)) {
        row.push(value);
      } else {
        setColumn(row, name, value);
      }
    }
    this.expect(")");
    return row;
  }
}

function metadata(data: unknown) {
  if (
    !data ||
    typeof data !== "object" ||
    !("names" in data) ||
    !Array.isArray(data.names) ||
    !data.names.every((key: unknown) => typeof key === "string") ||
    !("types" in data) ||
    typeof data.types !== "string"
  ) {
    throw new Error("Missing PostgreSQL field metadata.");
  }
  const names = data.names;
  return { names, oids: readOids(data.types, names.length) };
}

export function parsePgReadRecords(
  value: string,
  mode: "object" | "array",
): readonly unknown[] {
  const newline = value.indexOf("\n");
  if (newline === -1) {
    throw new Error("Missing PostgreSQL record header.");
  }
  const reader = new RecordReader(value, newline + 1);
  if (newline + 1 === value.length) {
    return [];
  }
  const { names, oids } = metadata(JSON.parse(value.slice(0, newline)));
  const rows: unknown[] = [];
  while (!reader.done) {
    rows.push(reader.row(names, oids, mode));
  }
  return rows;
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
  const { names, oids } = metadata(data);
  return (data.rows as string[]).map((text) => {
    const reader = new RecordReader(text);
    const row = reader.row(names, oids, mode);
    if (!reader.done) {
      throw new Error("Unexpected data after PostgreSQL record.");
    }
    return row;
  });
}
