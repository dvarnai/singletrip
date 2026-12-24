import { inArray } from "drizzle-orm";
import type { Column, GetColumnData, InferSelectModel, Table } from "drizzle-orm";
import type { SingleTripSession } from "../core/single-trip-session.ts";
import type { CoalescedBatchLoader } from "../core/types/coalesced-batch-loader.ts";
import type { SelectableDrizzleDatabase } from "./interfaces/selectable-drizzle-database.ts";
import type { TableRepositoryConfig } from "./types/table-repository-config.ts";

export class DrizzleTableRepository<
  TTable extends Table,
  TIdColumn extends Column,
  TDrizzleDb extends SelectableDrizzleDatabase,
  TMutationBuilder,
> {
  protected readonly session: SingleTripSession<TDrizzleDb, TMutationBuilder>;
  protected readonly table: TTable;
  protected readonly idColumn: TIdColumn;
  private readonly repositoryName: string;
  private readonly extractId: (
    row: InferSelectModel<TTable>,
  ) => GetColumnData<TIdColumn, "raw">;

  public constructor(
    config: TableRepositoryConfig<TTable, TIdColumn, TDrizzleDb, TMutationBuilder>,
  ) {
    if (!config.name.trim()) {
      throw new Error("Repository name cannot be empty.");
    }
    this.session = config.session;
    this.repositoryName = config.name;
    this.table = config.table;
    this.idColumn = config.idColumn;
    this.extractId = config.extractId;
  }

  protected get db(): TDrizzleDb {
    return this.session.db;
  }

  protected get step(): TMutationBuilder {
    return this.session.step;
  }

  public findById(
    id: GetColumnData<TIdColumn, "raw">,
  ): Promise<InferSelectModel<TTable> | null> {
    return this.coalesceBy(
      "byId",
      id,
      async (keys: readonly GetColumnData<TIdColumn, "raw">[]) => {
        const rows = (await this.session.db
          .select()
          .from(this.table)
          .where(
            inArray(this.idColumn, [...keys]),
          )) as readonly InferSelectModel<TTable>[];
        const byId = new Map<GetColumnData<TIdColumn, "raw">, InferSelectModel<TTable>>();
        for (const row of rows) {
          byId.set(this.extractId(row), row);
        }
        return byId;
      },
    );
  }

  public async findByIds(
    ids: readonly GetColumnData<TIdColumn, "raw">[],
  ): Promise<readonly InferSelectModel<TTable>[]> {
    if (ids.length === 0) {
      return [];
    }
    const wrapped = await Promise.all(
      ids.map(async (id) => ({ row: await this.findById(id) })),
    );
    const results: InferSelectModel<TTable>[] = [];
    for (const entry of wrapped) {
      if (entry.row !== null) {
        results.push(entry.row);
      }
    }
    return results;
  }

  protected coalesceBy<TKey, TValue>(
    loaderName: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null> {
    return this.session.coalesce(`${this.repositoryName}:${loaderName}`, key, loader);
  }
}
