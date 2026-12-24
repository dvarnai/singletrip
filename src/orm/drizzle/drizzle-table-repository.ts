import { inArray } from "drizzle-orm";
import type { Column, GetColumnData, InferSelectModel, Table } from "drizzle-orm";
import { CoalescingRepository } from "../../core/coalescing-repository.ts";
import type { SingleTripSession } from "../../core/single-trip-session.ts";
import type { SelectableDrizzleDatabase } from "./interfaces/selectable-drizzle-database.ts";
import type { TableRepositoryConfig } from "./types/table-repository-config.ts";

export class DrizzleTableRepository<
  TTable extends Table,
  TIdColumn extends Column,
  TDrizzleDb extends SelectableDrizzleDatabase,
  TMutationBuilder,
> extends CoalescingRepository<
  InferSelectModel<TTable>,
  GetColumnData<TIdColumn, "raw">,
  SingleTripSession<TDrizzleDb, TMutationBuilder>
> {
  protected readonly table: TTable;
  protected readonly idColumn: TIdColumn;
  private readonly extractId: (
    row: InferSelectModel<TTable>,
  ) => GetColumnData<TIdColumn, "raw">;

  public constructor(
    config: TableRepositoryConfig<TTable, TIdColumn, TDrizzleDb, TMutationBuilder>,
  ) {
    super(config.session, config.name);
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

  protected override async loadByIds(
    keys: readonly GetColumnData<TIdColumn, "raw">[],
  ): Promise<ReadonlyMap<GetColumnData<TIdColumn, "raw">, InferSelectModel<TTable>>> {
    const rows = (await this.session.db
      .select()
      .from(this.table)
      .where(inArray(this.idColumn, [...keys]))) as readonly InferSelectModel<TTable>[];
    const byId = new Map<GetColumnData<TIdColumn, "raw">, InferSelectModel<TTable>>();
    for (const row of rows) {
      byId.set(this.extractId(row), row);
    }
    return byId;
  }
}
