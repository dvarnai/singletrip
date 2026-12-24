import type { Column, GetColumnData, SQL } from "drizzle-orm";
import type { SelectedFieldsFlat } from "drizzle-orm/pg-core";

export type PgSelectedRow<TSelection extends SelectedFieldsFlat> = {
  [K in keyof TSelection]: TSelection[K] extends Column
    ? GetColumnData<TSelection[K]>
    : TSelection[K] extends SQL<infer TSql>
      ? TSql
      : TSelection[K] extends SQL.Aliased<infer TAliased>
        ? TAliased
        : unknown;
};
