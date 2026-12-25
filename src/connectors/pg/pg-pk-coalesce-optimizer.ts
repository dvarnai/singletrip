import { setColumn } from "../../core/set-column.ts";
import type { BatchOptimizerOptions } from "../../core/types/batch-optimizer-options.ts";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import type { TableOptimizerMetadata } from "../../core/types/table-optimizer-metadata.ts";
import { quotePgIdent } from "./pg-fuse-guard-compiler.ts";
import type { PgReadPlanReporter } from "./pg-read-plan-reporter.ts";
import { parseOptimizablePgSelect } from "./pg-simple-select-parser.ts";
import { pgTextTypes } from "./pg-text-rows.ts";
import type { CoalescedPkBatchPlan } from "./types/coalesced-pk-batch-plan.ts";
import type { SimplePgSelectColumn } from "./types/simple-pg-select-column.ts";

function resolveExplicitColumns(
  selectAll: boolean,
  astCols: readonly SimplePgSelectColumn[],
  tableMeta: TableOptimizerMetadata,
): readonly SimplePgSelectColumn[] | null {
  if (!selectAll) {
    return astCols;
  }
  if (!tableMeta.columns || tableMeta.columns.length === 0) {
    return null;
  }
  return tableMeta.columns.map((col) => ({
    columnName: col,
    outputAlias: col,
  }));
}

function isScalarPkValue(val: unknown): val is string | number | bigint {
  if (typeof val === "string") {
    // A text parameter may itself be a PostgreSQL array, including [lo:hi]={...}.
    // ANY cannot bind an array of arrays. Preserve those inputs as scalar binds.
    const first = val.trimStart().charAt(0);
    return first !== "{" && first !== "[";
  }
  return typeof val === "bigint" || (typeof val === "number" && Number.isFinite(val));
}

function tryExtractSinglePkLookup(
  item: ReadBatchItem,
  schemaMeta: Readonly<Record<string, TableOptimizerMetadata>>,
): {
  readonly tableName: string;
  readonly pkColumn: string;
  readonly pkValue: string | number | bigint;
  readonly columns: readonly SimplePgSelectColumn[];
} | null {
  if (item.label.startsWith("guard:") || Boolean(item.columnCastModes?.length)) {
    return null;
  }
  const ast = parseOptimizablePgSelect(item.payload.sql, item.payload.params);
  if (ast?.conjuncts.length !== 1 || !Object.hasOwn(schemaMeta, ast.tableName)) {
    return null;
  }
  const tableMeta = schemaMeta[ast.tableName];
  const pkCol = tableMeta?.primaryKey.length === 1 ? tableMeta.primaryKey[0] : undefined;
  const conj = ast.conjuncts[0];
  if (!tableMeta || !pkCol || conj?.operator !== "=" || conj.columnName !== pkCol) {
    return null;
  }
  const paramSlot = conj.paramIndices[0];
  const rawVal = paramSlot !== undefined ? item.payload.params[paramSlot - 1] : undefined;
  const cols = resolveExplicitColumns(ast.selectAll, ast.columns, tableMeta);
  if (!isScalarPkValue(rawVal) || !cols?.length) {
    return null;
  }
  return {
    tableName: ast.tableName,
    pkColumn: pkCol,
    pkValue: rawVal,
    columns: cols,
  };
}

function collectEligiblePkGroups(
  items: readonly ReadBatchItem[],
  schemaMeta: Readonly<Record<string, TableOptimizerMetadata>>,
): ReadonlyMap<
  string,
  {
    readonly tableName: string;
    readonly pkColumn: string;
    readonly members: {
      readonly originalIndex: number;
      readonly item: ReadBatchItem;
      readonly pkValue: string | number | bigint;
      readonly columns: readonly SimplePgSelectColumn[];
    }[];
  }
> {
  const groupsByKey = new Map<
    string,
    {
      readonly tableName: string;
      readonly pkColumn: string;
      readonly members: {
        readonly originalIndex: number;
        readonly item: ReadBatchItem;
        readonly pkValue: string | number | bigint;
        readonly columns: readonly SimplePgSelectColumn[];
      }[];
    }
  >();

  for (const [idx, item] of items.entries()) {
    const extracted = tryExtractSinglePkLookup(item, schemaMeta);
    if (!extracted) {
      continue;
    }
    const bucketKey = `${extracted.tableName}|${typeof extracted.pkValue}`;
    let group = groupsByKey.get(bucketKey);
    if (!group) {
      group = {
        tableName: extracted.tableName,
        pkColumn: extracted.pkColumn,
        members: [],
      };
      groupsByKey.set(bucketKey, group);
    }
    group.members.push({
      originalIndex: idx,
      item,
      pkValue: extracted.pkValue,
      columns: extracted.columns,
    });
  }

  return groupsByKey;
}

function mergedPkPayload(
  tableName: string,
  pkColumn: string,
  columns: readonly string[],
  values: readonly (string | number | bigint)[],
) {
  const projection = columns.map(quotePgIdent).join(", ");
  const table = quotePgIdent(tableName);
  const pk = quotePgIdent(pkColumn);
  const lookup = `SELECT ${projection} FROM ${table} WHERE ${table}.${pk} =`;
  if (values.length === 1) {
    return { sql: `${lookup} $1`, params: [values[0]] };
  }
  // The lookup infers the array type and scans the table once. Joining the
  // matches back to that typed array lets PostgreSQL apply the same equality
  // to each input spelling. The last field is private to the demultiplexer.
  return {
    sql: `WITH "_st_pk_rows" AS MATERIALIZED (${lookup} ANY($1))
SELECT r.*, k.position::text FROM "_st_pk_rows" r
JOIN pg_catalog.unnest($1) WITH ORDINALITY AS k(value, position) ON r.${pk} = k.value`,
    params: [values],
  };
}

function indexPkRows(
  rows: readonly unknown[],
  keyCount: number,
  columnCount: number,
): ReadonlyMap<number, readonly unknown[]> {
  const byPosition = new Map<number, readonly unknown[]>();
  for (const raw of rows) {
    if (!Array.isArray(raw)) {
      throw new Error("Expected an array row from a primary key lookup.");
    }
    const row = raw as readonly unknown[];
    const position = keyCount === 1 ? 1 : Number(row[columnCount]);
    if (
      !Number.isSafeInteger(position) ||
      position < 1 ||
      position > keyCount ||
      byPosition.has(position)
    ) {
      throw new Error("Invalid position in a coalesced primary key result.");
    }
    byPosition.set(position, row);
  }
  return byPosition;
}

function buildTableGroupDemuxer(
  tableName: string,
  grp: {
    readonly pkColumn: string;
    readonly members: readonly {
      readonly originalIndex: number;
      readonly item: ReadBatchItem;
      readonly pkValue: string | number | bigint;
      readonly columns: readonly SimplePgSelectColumn[];
    }[];
  },
  reducedIndex: number,
): {
  readonly mergedItem: ReadBatchItem;
  readonly savedCount: number;
  readonly decodeIntoOutputs: (unionRows: readonly unknown[], outputs: unknown[]) => void;
  readonly reducedIndex: number;
} | null {
  const leader = grp.members[0];
  if (!leader) {
    return null;
  }

  const unionCols: string[] = [grp.pkColumn];
  const colIndexMap = new Map<string, number>([[grp.pkColumn, 0]]);
  const positions = new Map<string | number | bigint, number>();

  for (const member of grp.members) {
    if (!positions.has(member.pkValue)) {
      positions.set(member.pkValue, positions.size + 1);
    }
    for (const col of member.columns) {
      if (!colIndexMap.has(col.columnName)) {
        colIndexMap.set(col.columnName, unionCols.length);
        unionCols.push(col.columnName);
      }
    }
  }

  const types = leader.item.driverOptions?.types;
  const hasHeterogeneousDecoders = grp.members.some(
    (m) => m.item.driverOptions?.types !== types,
  );
  // The proxy defers application parsers until after projection. A low-level
  // driver override could transform the position itself before routing.
  if (
    positions.size > 1 &&
    (hasHeterogeneousDecoders || (types !== undefined && types !== pgTextTypes))
  ) {
    return null;
  }

  const savedCount = grp.members.length - 1;
  const baseDriverOptions: Record<string, unknown> = {
    ...leader.item.driverOptions,
  };
  if (hasHeterogeneousDecoders) {
    delete baseDriverOptions.types;
    baseDriverOptions.singletripForceJsonEnvelope = true;
  }
  const mergedItem: ReadBatchItem = {
    label: `coalesced-pk:${tableName}`,
    payload: mergedPkPayload(tableName, grp.pkColumn, unionCols, [...positions.keys()]),
    resultMode: "array",
    ...(Object.keys(baseDriverOptions).length > 0
      ? { driverOptions: baseDriverOptions }
      : {}),
    decodeRows: (rows) => rows,
  };

  const decodeIntoOutputs = (unionRows: readonly unknown[], outputs: unknown[]): void => {
    const byPosition = indexPkRows(unionRows, positions.size, unionCols.length);
    for (const member of grp.members) {
      const matched = byPosition.get(positions.get(member.pkValue) ?? 0);
      let decoded: unknown;
      if (!matched) {
        decoded = member.item.decodeRows([]);
      } else if (member.item.resultMode === "array") {
        decoded = member.item.decodeRows([
          member.columns.map((c) => matched[colIndexMap.get(c.columnName) ?? 0]),
        ]);
      } else {
        const projectedObj: Record<string, unknown> = {};
        for (const c of member.columns) {
          setColumn(
            projectedObj,
            c.outputAlias,
            matched[colIndexMap.get(c.columnName) ?? 0],
          );
        }
        decoded = member.item.decodeRows([projectedObj]);
      }
      outputs[member.originalIndex] = decoded;
    }
  };

  return { mergedItem, savedCount, decodeIntoOutputs, reducedIndex };
}

export function planPkPointLookupCoalescing(
  items: readonly ReadBatchItem[],
): CoalescedPkBatchPlan | null {
  return planPgLookups(items);
}

export function planPgLookups(
  items: readonly ReadBatchItem[],
  reporter?: PgReadPlanReporter,
): CoalescedPkBatchPlan | null {
  if (items.length < 2) {
    return null;
  }
  const { singletripOptimizerOptions, singletripSchemaMetadata } =
    items[0]?.driverOptions ?? {};
  const optimizerOpts = singletripOptimizerOptions as BatchOptimizerOptions | undefined;
  if (optimizerOpts?.coalescePkPointLookups === false) {
    return null;
  }
  const schemaMeta = singletripSchemaMetadata as
    Readonly<Record<string, TableOptimizerMetadata>> | undefined;
  if (!schemaMeta) {
    return null;
  }

  const groupsByTable = collectEligiblePkGroups(items, schemaMeta);
  const absorbedIndices = new Set<number>();
  const reducedItems: ReadBatchItem[] = [];
  const groupDemuxers: {
    readonly reducedIndex: number;
    readonly decodeIntoOutputs: (
      unionRows: readonly unknown[],
      outputs: unknown[],
    ) => void;
  }[] = [];
  let savedPhysicalQueries = 0;

  for (const grp of groupsByTable.values()) {
    if (grp.members.length < 2) {
      continue;
    }
    const built = buildTableGroupDemuxer(grp.tableName, grp, reducedItems.length);
    if (built) {
      for (const member of grp.members) {
        absorbedIndices.add(member.originalIndex);
      }
      reducedItems.push(built.mergedItem);
      reporter?.addInput(grp.members.map((member) => member.originalIndex));
      savedPhysicalQueries += built.savedCount;
      groupDemuxers.push({
        reducedIndex: built.reducedIndex,
        decodeIntoOutputs: built.decodeIntoOutputs,
      });
    }
  }

  if (groupDemuxers.length === 0) {
    return null;
  }

  const passthroughMappings: {
    readonly originalIndex: number;
    readonly reducedIndex: number;
  }[] = [];

  for (const [idx, item] of items.entries()) {
    if (!absorbedIndices.has(idx)) {
      passthroughMappings.push({
        originalIndex: idx,
        reducedIndex: reducedItems.length,
      });
      reducedItems.push(item);
      reporter?.addInput([idx]);
    }
  }

  return {
    reducedItems,
    savedPhysicalQueries,
    demultiplex: (reducedResults: readonly unknown[]) => {
      const outputs = new Array<unknown>(items.length);
      for (const mapping of passthroughMappings) {
        outputs[mapping.originalIndex] = reducedResults[mapping.reducedIndex];
      }
      for (const demux of groupDemuxers) {
        const unionRows =
          (reducedResults[demux.reducedIndex] as readonly unknown[] | undefined) ?? [];
        demux.decodeIntoOutputs(unionRows, outputs);
      }
      return outputs;
    },
  };
}
