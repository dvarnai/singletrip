import type { BatchOptimizerOptions } from "../../core/types/batch-optimizer-options.ts";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import type { TableOptimizerMetadata } from "../../core/types/table-optimizer-metadata.ts";
import { quotePgIdent } from "./pg-fuse-guard-compiler.ts";
import { parseSimplePgSelect } from "./pg-simple-select-parser.ts";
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
  if (typeof val === "string" || typeof val === "bigint") {
    return true;
  }
  return typeof val === "number" && Number.isFinite(val);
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
  const ast = parseSimplePgSelect(item.payload.sql, item.payload.params);
  if (ast?.conjuncts.length !== 1) {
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
  absorbedIndices: Set<number>,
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
  const distinctPkValues: (string | number | bigint)[] = [];
  const seenPkKeys = new Set<string>();

  for (const member of grp.members) {
    absorbedIndices.add(member.originalIndex);
    const pkKey = String(member.pkValue);
    if (!seenPkKeys.has(pkKey)) {
      seenPkKeys.add(pkKey);
      distinctPkValues.push(member.pkValue);
    }
    for (const col of member.columns) {
      if (!colIndexMap.has(col.columnName)) {
        colIndexMap.set(col.columnName, unionCols.length);
        unionCols.push(col.columnName);
      }
    }
  }

  const selectColsSql = unionCols.map((col) => quotePgIdent(col)).join(", ");
  const quotedTable = quotePgIdent(tableName);
  const quotedPk = quotePgIdent(grp.pkColumn);
  const mergedPayload =
    distinctPkValues.length === 1
      ? {
          sql: `SELECT ${selectColsSql} FROM ${quotedTable} WHERE ${quotedTable}.${quotedPk} = $1`,
          params: [distinctPkValues[0]],
        }
      : {
          sql: `SELECT ${selectColsSql} FROM ${quotedTable} WHERE ${quotedTable}.${quotedPk} = ANY($1)`,
          params: [distinctPkValues],
        };

  const savedCount = grp.members.length - 1;
  const leaderMode = leader.item.resultMode ?? "object";
  const leaderTypes = leader.item.driverOptions?.types;
  const hasHeterogeneousDecoders = grp.members.some(
    (m) =>
      (m.item.resultMode ?? "object") !== leaderMode ||
      m.item.driverOptions?.types !== leaderTypes,
  );
  const baseDriverOptions: Record<string, unknown> = {
    ...leader.item.driverOptions,
  };
  if (hasHeterogeneousDecoders) {
    delete baseDriverOptions.types;
    baseDriverOptions.singletripForceJsonEnvelope = true;
  }
  const mergedItem: ReadBatchItem = {
    label: `coalesced-pk:${tableName}`,
    payload: mergedPayload,
    resultMode: "array",
    ...(Object.keys(baseDriverOptions).length > 0
      ? { driverOptions: baseDriverOptions }
      : {}),
    decodeRows: (rows) => rows,
  };

  const decodeIntoOutputs = (unionRows: readonly unknown[], outputs: unknown[]): void => {
    const byPk = new Map<string, readonly unknown[]>();
    for (const rawRow of unionRows) {
      if (Array.isArray(rawRow)) {
        const arr = rawRow as readonly unknown[];
        byPk.set(String(arr[0]), arr);
      }
    }
    for (const member of grp.members) {
      const matched = byPk.get(String(member.pkValue));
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
          projectedObj[c.outputAlias] = matched[colIndexMap.get(c.columnName) ?? 0];
        }
        decoded = member.item.decodeRows([projectedObj]);
      }
      outputs[member.originalIndex] =
        member.originalIndex === leader.originalIndex && Array.isArray(decoded)
          ? { rows: decoded as readonly unknown[], __singletripSavedCtes: savedCount }
          : decoded;
    }
  };

  return { mergedItem, savedCount, decodeIntoOutputs, reducedIndex };
}

export function planPkPointLookupCoalescing(
  items: readonly ReadBatchItem[],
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
  const coalescedTables = [...groupsByTable.entries()].filter(
    ([, grp]) => grp.members.length >= 2,
  );
  if (coalescedTables.length === 0) {
    return null;
  }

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

  for (const [, grp] of coalescedTables) {
    const built = buildTableGroupDemuxer(
      grp.tableName,
      grp,
      reducedItems.length,
      absorbedIndices,
    );
    if (built) {
      reducedItems.push(built.mergedItem);
      savedPhysicalQueries += built.savedCount;
      groupDemuxers.push({
        reducedIndex: built.reducedIndex,
        decodeIntoOutputs: built.decodeIntoOutputs,
      });
    }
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
