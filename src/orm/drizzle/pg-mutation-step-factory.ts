import type { PgDialect, PgInsertValue, PgSession, PgTable } from "drizzle-orm/pg-core";
import { PgDeleteStepBuilder } from "./pg-delete-step-builder.ts";
import { PgInsertStepBuilder } from "./pg-insert-step-builder.ts";
import { PgUpdateStepBuilder } from "./pg-update-step-builder.ts";
import type { PgUpdateValues } from "./types/pg-update-values.ts";

export class PgMutationStepFactory {
  private readonly dialect: PgDialect;
  private readonly session: PgSession;

  public constructor(dialect: PgDialect, session: PgSession) {
    this.dialect = dialect;
    this.session = session;
  }

  public insert<TTable extends PgTable>(
    table: TTable,
  ): {
    readonly values: (
      valueOrValues: PgInsertValue<TTable> | readonly PgInsertValue<TTable>[],
    ) => PgInsertStepBuilder<TTable>;
  } {
    return {
      values: (valueOrValues) => {
        const rows = Array.isArray(valueOrValues)
          ? (valueOrValues as readonly PgInsertValue<TTable>[])
          : [valueOrValues as PgInsertValue<TTable>];
        return new PgInsertStepBuilder<TTable>({
          table,
          dialect: this.dialect,
          session: this.session,
          rows,
        });
      },
    };
  }

  public update<TTable extends PgTable>(
    table: TTable,
  ): {
    readonly set: (values: PgUpdateValues<TTable>) => PgUpdateStepBuilder<TTable>;
  } {
    return {
      set: (values) =>
        new PgUpdateStepBuilder<TTable>({
          table,
          dialect: this.dialect,
          session: this.session,
          values,
        }),
    };
  }

  public delete<TTable extends PgTable>(table: TTable): PgDeleteStepBuilder<TTable> {
    return new PgDeleteStepBuilder<TTable>({
      table,
      dialect: this.dialect,
      session: this.session,
    });
  }
}
