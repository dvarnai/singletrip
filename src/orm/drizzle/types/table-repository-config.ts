import type { Column, GetColumnData, InferSelectModel, Table } from "drizzle-orm";
import type { SingleTripSession } from "../../../core/single-trip-session.ts";
import type { SelectableDrizzleDatabase } from "../interfaces/selectable-drizzle-database.ts";

export type TableRepositoryConfig<
  TTable extends Table,
  TIdColumn extends Column,
  TDrizzleDb extends SelectableDrizzleDatabase,
  TMutationBuilder,
> = {
  readonly session: SingleTripSession<TDrizzleDb, TMutationBuilder>;
  readonly name: string;
  readonly table: TTable;
  readonly idColumn: TIdColumn;
  readonly extractId: (row: InferSelectModel<TTable>) => GetColumnData<TIdColumn, "raw">;
};
