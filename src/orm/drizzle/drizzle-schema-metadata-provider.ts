import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import type { SchemaMetadataProvider } from "../../core/interfaces/schema-metadata-provider.ts";
import type { CompositeForeignKeyMetadata } from "../../core/types/composite-foreign-key-metadata.ts";
import type { TableOptimizerMetadata } from "../../core/types/table-optimizer-metadata.ts";

export class DrizzleSchemaMetadataProvider implements SchemaMetadataProvider {
  private readonly schema: Record<string, unknown>;

  public constructor(schema: Record<string, unknown>) {
    this.schema = schema;
  }

  public extractSchemaMetadata(): Readonly<Record<string, TableOptimizerMetadata>> {
    const metadataByTable: Record<string, TableOptimizerMetadata> = {};

    for (const entry of Object.values(this.schema)) {
      if (!is(entry, PgTable)) {
        continue;
      }
      const cfg = getTableConfig(entry);
      const singlePks = cfg.columns.filter((c) => c.primary).map((c) => c.name);
      const compositePks =
        cfg.primaryKeys.length > 0 && cfg.primaryKeys[0]
          ? cfg.primaryKeys[0].columns.map((c) => c.name)
          : [];
      const primaryKey = compositePks.length > 0 ? compositePks : singlePks;

      const compositeForeignKeys: CompositeForeignKeyMetadata[] = [];
      for (const fk of cfg.foreignKeys) {
        const ref = fk.reference();
        if (ref.columns.length >= 2) {
          const refTableCfg = getTableConfig(ref.foreignTable);
          if (
            refTableCfg.schema !== cfg.schema ||
            ref.columns.some((column, i) => {
              // FK declarations can contain extra-config proxies. Only the
              // actual table columns implement the concrete SQL type.
              const local = cfg.columns.find((c) => c.name === column.name);
              const foreign = refTableCfg.columns.find(
                (c) => c.name === ref.foreignColumns[i]?.name,
              );
              return !local || local.getSQLType() !== foreign?.getSQLType();
            })
          ) {
            continue;
          }
          compositeForeignKeys.push({
            columns: ref.columns.map((c) => c.name),
            referencedTable: refTableCfg.name,
            referencedColumns: ref.foreignColumns.map((c) => c.name),
          });
        }
      }

      const uniqueSets: (readonly string[])[] = [
        ...cfg.columns.filter((c) => c.isUnique).map((c) => [c.name]),
        ...cfg.uniqueConstraints.map((u) => u.columns.map((c) => c.name)),
      ];

      metadataByTable[cfg.name] = {
        tableName: cfg.name,
        primaryKey,
        columns: cfg.columns.map((c) => c.name),
        notNullColumns: cfg.columns.filter((c) => c.notNull).map((c) => c.name),
        ...(uniqueSets.length > 0 ? { uniqueColumns: uniqueSets } : {}),
        ...(compositeForeignKeys.length > 0 ? { compositeForeignKeys } : {}),
      };
    }

    return metadataByTable;
  }
}
