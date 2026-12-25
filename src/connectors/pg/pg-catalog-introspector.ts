import type { CompositeForeignKeyMetadata } from "../../core/types/composite-foreign-key-metadata.ts";
import type { TableOptimizerMetadata } from "../../core/types/table-optimizer-metadata.ts";
import type { PgDriverClient } from "./interfaces/pg-driver-client.ts";

const INTROSPECT_COLUMNS_AND_CONSTRAINTS_SQL = `
  WITH table_cols AS (
    SELECT
      c.relname AS table_name,
      array_agg(a.attname::text ORDER BY a.attnum) AS columns,
      COALESCE(
        array_agg(a.attname::text ORDER BY a.attnum) FILTER (WHERE a.attnotnull),
        ARRAY[]::text[]
      ) AS not_null_columns
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = $1
      AND c.relkind IN ('r', 'p')
      AND a.attnum > 0
      AND NOT a.attisdropped
    GROUP BY c.relname
  ),
  table_constraints AS (
    SELECT
      c.relname AS table_name,
      con.contype::text AS contype,
      ARRAY(
        SELECT a.attname::text
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      ) AS local_cols,
      ref_c.relname AS ref_table,
      CASE
        WHEN con.confrelid <> 0 THEN ARRAY(
          SELECT ra.attname::text
          FROM unnest(con.confkey) WITH ORDINALITY AS rk(attnum, ord)
          JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = rk.attnum
          ORDER BY rk.ord
        )
        ELSE ARRAY[]::text[]
      END AS ref_cols
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class ref_c ON ref_c.oid = con.confrelid
    WHERE n.nspname = $1
      AND con.contype IN ('p', 'u', 'f')
      AND con.convalidated
      AND NOT con.condeferrable
      AND (NOT c.relhassubclass OR c.relkind = 'p')
      AND (con.contype <> 'f' OR (
        ref_c.relnamespace = c.relnamespace
        AND NOT EXISTS (
          SELECT 1
          FROM unnest(con.conkey, con.confkey) AS k(local_num, ref_num)
          JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.local_num
          JOIN pg_attribute r ON r.attrelid = con.confrelid AND r.attnum = k.ref_num
          WHERE a.atttypid <> r.atttypid OR a.attcollation <> r.attcollation
        )
      ))
  )
  SELECT
    tc.table_name,
    tc.columns,
    tc.not_null_columns,
    COALESCE(
      json_agg(
        json_build_object(
          'contype', tcon.contype,
          'local_cols', tcon.local_cols,
          'ref_table', tcon.ref_table,
          'ref_cols', tcon.ref_cols
        )
      ) FILTER (WHERE tcon.contype IS NOT NULL),
      '[]'::json
    ) AS constraints
  FROM table_cols tc
  LEFT JOIN table_constraints tcon ON tcon.table_name = tc.table_name
  GROUP BY tc.table_name, tc.columns, tc.not_null_columns
`;

export async function introspectPgSchemaMetadata(
  client: Pick<PgDriverClient, "query">,
  schemaName = "public",
): Promise<Readonly<Record<string, TableOptimizerMetadata>>> {
  const response = await client.query({
    text: INTROSPECT_COLUMNS_AND_CONSTRAINTS_SQL,
    values: [schemaName],
  });

  const metadata: Record<string, TableOptimizerMetadata> = {};

  for (const rawRow of response.rows) {
    const row = rawRow as {
      readonly table_name: string;
      readonly columns: readonly string[];
      readonly not_null_columns?: readonly string[];
      readonly constraints:
        | string
        | readonly {
            readonly contype: string;
            readonly local_cols: readonly string[];
            readonly ref_table: string | null;
            readonly ref_cols: readonly string[];
          }[];
    };

    const parsedConstraints =
      typeof row.constraints === "string"
        ? (JSON.parse(row.constraints) as readonly {
            readonly contype: string;
            readonly local_cols: readonly string[];
            readonly ref_table: string | null;
            readonly ref_cols: readonly string[];
          }[])
        : row.constraints;

    let primaryKey: readonly string[] = [];
    const uniqueColumns: (readonly string[])[] = [];
    const compositeForeignKeys: CompositeForeignKeyMetadata[] = [];

    for (const con of parsedConstraints) {
      if (con.contype === "p") {
        primaryKey = con.local_cols;
      } else if (con.contype === "u") {
        uniqueColumns.push(con.local_cols);
      } else if (
        con.contype === "f" &&
        con.ref_table &&
        con.local_cols.length >= 2 &&
        con.local_cols.length === con.ref_cols.length
      ) {
        compositeForeignKeys.push({
          columns: con.local_cols,
          referencedTable: con.ref_table,
          referencedColumns: con.ref_cols,
        });
      }
    }

    metadata[row.table_name] = {
      tableName: row.table_name,
      primaryKey,
      columns: row.columns,
      ...(row.not_null_columns ? { notNullColumns: row.not_null_columns } : {}),
      ...(uniqueColumns.length > 0 ? { uniqueColumns } : {}),
      ...(compositeForeignKeys.length > 0 ? { compositeForeignKeys } : {}),
    };
  }

  return metadata;
}
