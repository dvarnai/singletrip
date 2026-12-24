import { ident, table } from "./pg-helper-options.ts";
import type { PgAncestorsOptions } from "./types/pg-ancestors-options.ts";
import type { PgQueryConfig } from "./types/pg-query-config.ts";
import type { PgRelatedRowsOptions } from "./types/pg-related-rows-options.ts";
import type { PgRowSource } from "./types/pg-row-source.ts";

function bounded(value: number, name: string, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `${name} must be an integer between ${String(min)} and ${String(max)}.`,
    );
  }
  return value;
}

function projected(source: PgRowSource, prefix: string) {
  const columns = source.columns;
  if (
    !Array.isArray(columns) ||
    !columns.length ||
    new Set(columns).size !== columns.length
  ) {
    throw new TypeError("Select a nonempty list of distinct columns.");
  }
  return Array.from(columns, (column: string) => ({
    name: ident(column),
    alias: ident(prefix + "_" + column),
  }));
}

function ordering(source: PgRowSource, alias: string) {
  const terms = new Map<string, string>();
  const key = ident(source.key);
  for (const { column, direction = "asc" } of source.orderBy ?? []) {
    const name = ident(column);
    if (terms.has(name) || !["asc", "desc"].includes(direction)) {
      throw new TypeError("Use distinct orderBy columns with asc or desc direction.");
    }
    terms.set(name, direction === "asc" ? "ASC" : "DESC");
  }
  if (!terms.has(key)) {
    terms.set(key, "ASC");
  }
  return {
    names: [...terms.keys()],
    sql: [...terms].map(([col, dir]) => `${alias}.${col} ${dir}`).join(", "),
  };
}

function parentFilter(options: PgRelatedRowsOptions) {
  if (Object.hasOwn(options, "parentKeys") && Object.hasOwn(options, "where")) {
    throw new TypeError("Do not combine parentKeys and where.");
  }
  if (Array.isArray(options.parentKeys)) {
    return { sql: `p.${ident(options.parent.key)} = ANY($1)`, value: options.parentKeys };
  }
  if (options.where?.value !== undefined) {
    const op = options.where.value === null ? "IS NOT DISTINCT FROM" : "=";
    return {
      sql: `p.${ident(options.where.column)} ${op} $1`,
      value: options.where.value,
    };
  }
  throw new TypeError(
    "Provide either an array of parentKeys or a parent where equality filter.",
  );
}

function parentLink(child: PgRowSource & { readonly parentKey: string }) {
  if (child.key === child.parentKey) {
    throw new TypeError("Use distinct key and parentKey columns.");
  }
  return ident(child.parentKey);
}

/**
 * One row per selected child, or one null-extended child for an empty parent.
 * The parent_ and child_ columns retain their native PostgreSQL field types.
 */
export function pgRelatedRows(options: PgRelatedRowsOptions): PgQueryConfig {
  const { parent, child } = options;
  const limit = bounded(options.limitPerParent, "limitPerParent", 1, 1000);
  const filter = parentFilter(options);
  const parents = projected(parent, "parent");
  const children = projected(child, "child");
  const parentOrder = ordering(parent, "p");
  const childOrder = ordering(child, "c");
  const selected = [
    ...parents.map((col) => `p.${col.name} AS ${col.alias}`),
    ...children.map((col) => `c.${col.name} AS ${col.alias}`),
  ];
  // Include non-projected ordering keys in the lateral subquery. The outer
  // ORDER BY preserves per-parent order independently of the join strategy.
  const inner = new Set([...children.map((col) => col.name), ...childOrder.names]);
  return {
    text: `SELECT ${selected.join(", ")}
FROM ${table(parent)} AS p
LEFT JOIN LATERAL (
  SELECT ${[...inner].map((name) => "c." + name).join(", ")}
  FROM ${table(child)} AS c
  WHERE c.${parentLink(child)} = p.${ident(parent.key)}
  ORDER BY ${childOrder.sql}
  LIMIT $2
) AS c ON TRUE
WHERE ${filter.sql}
ORDER BY ${parentOrder.sql}, ${childOrder.sql}`,
    values: [filter.value, limit],
  };
}

/** Follow a unique parent chain, starting at depth zero and stopping before a repeated key. */
export function pgAncestors(options: PgAncestorsOptions): PgQueryConfig {
  const depth = bounded(options.maxDepth, "maxDepth", 0, 1000);
  const rows = bounded(options.maxRows, "maxRows", 1, 1001);
  if (options.start === undefined || options.start === null) {
    throw new TypeError("Provide a non-null starting key.");
  }
  const source = table(options);
  const key = ident(options.key);
  const link = parentLink(options);
  const columns = projected(options, "node");
  const values = columns.map((col) => "n." + col.name).join(", ");
  const aliases = columns.map((col) => col.alias).join(", ");
  const chain = options.table === "_st_chain" ? "_st_chain_1" : "_st_chain";
  // Use the same array operation for both terms. ARRAY[n.key] could retain a
  // length or precision modifier that PostgreSQL drops in the recursive term.
  return {
    text: `WITH RECURSIVE ${chain} (depth, path, next_key, ${aliases}) AS (
  SELECT 0, array_append(NULL, n.${key}), n.${link}, ${values}
  FROM ${source} AS n
  WHERE n.${key} = $1
  UNION ALL
  SELECT w.depth + 1, array_append(w.path, n.${key}), n.${link}, ${values}
  FROM ${chain} AS w
  JOIN ${source} AS n ON n.${key} = w.next_key
  WHERE w.depth < $2 AND NOT (n.${key} = ANY(w.path))
)
SELECT depth, ${aliases} FROM ${chain}
ORDER BY depth ASC
LIMIT $3`,
    // Bound the recursion itself even when the row cap is less than the depth.
    values: [options.start, Math.min(depth, rows - 1), rows],
  };
}
