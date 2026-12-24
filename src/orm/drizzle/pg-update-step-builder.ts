import { and, getTableColumns, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgUpdateBuilder } from "drizzle-orm/pg-core";
import type {
  PgDialect,
  PgSession,
  PgTable,
  SelectedFieldsFlat,
  SelectedFieldsOrdered,
} from "drizzle-orm/pg-core";
import type { MutationStepDescriptor } from "../../core/interfaces/mutation-step-descriptor.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import {
  computeColumnCastModes,
  decodeReturningRow,
  orderSelectionFields,
} from "./pg-row-mapper.ts";
import type { PgSelectedRow } from "./types/pg-selected-row.ts";
import type { PgUpdateValues } from "./types/pg-update-values.ts";

export class PgUpdateStepBuilder<
  TTable extends PgTable,
  TResult = readonly never[],
> implements MutationStepDescriptor<TResult> {
  private readonly table: TTable;
  private readonly dialect: PgDialect;
  private readonly session: PgSession;
  private readonly values: PgUpdateValues<TTable>;
  private readonly whereClause: SQL | undefined;
  private readonly returningSelection: SelectedFieldsFlat | "all" | undefined;

  public constructor(options: {
    readonly table: TTable;
    readonly dialect: PgDialect;
    readonly session: PgSession;
    readonly values: PgUpdateValues<TTable>;
    readonly whereClause?: SQL | undefined;
    readonly returningSelection?: SelectedFieldsFlat | "all" | undefined;
  }) {
    this.table = options.table;
    this.dialect = options.dialect;
    this.session = options.session;
    this.values = options.values;
    this.whereClause = options.whereClause;
    this.returningSelection = options.returningSelection;
  }

  public where(condition: SQL | undefined): PgUpdateStepBuilder<TTable, TResult> {
    return new PgUpdateStepBuilder<TTable, TResult>({
      table: this.table,
      dialect: this.dialect,
      session: this.session,
      values: this.values,
      whereClause: condition,
      returningSelection: this.returningSelection,
    });
  }

  public returning(): PgUpdateStepBuilder<TTable, TTable["$inferSelect"][]>;
  public returning<TSelection extends SelectedFieldsFlat>(
    fields: TSelection,
  ): PgUpdateStepBuilder<TTable, PgSelectedRow<TSelection>[]>;
  public returning<TSelection extends SelectedFieldsFlat>(
    fields?: TSelection,
  ): PgUpdateStepBuilder<TTable, TTable["$inferSelect"][] | PgSelectedRow<TSelection>[]> {
    return new PgUpdateStepBuilder({
      table: this.table,
      dialect: this.dialect,
      session: this.session,
      values: this.values,
      whereClause: this.whereClause,
      returningSelection: fields ?? "all",
    });
  }

  public toMutationStepSpec(name: string): MutationStepSpec<TResult> {
    const orderedFields = this.resolveOrderedReturning();
    const castModes = orderedFields ? computeColumnCastModes(orderedFields) : [];

    return {
      name,
      kind: "update",
      unguardedQuery: this.compileWithWhere(this.whereClause),
      buildGuardedQuery: (guardPredicateSql: string) =>
        this.compileWithWhere(and(this.whereClause, sql.raw(guardPredicateSql))),
      resultMode: "array",
      columnCastModes: castModes,
      hasReturning: Boolean(orderedFields && orderedFields.length > 0),
      decodeRows: (rows) => {
        if (!orderedFields) {
          return [] as unknown as TResult;
        }
        return (rows as readonly (readonly unknown[])[]).map((row) =>
          decodeReturningRow(orderedFields, row),
        ) as TResult;
      },
    };
  }

  private resolveOrderedReturning(): SelectedFieldsOrdered | undefined {
    if (!this.returningSelection) {
      return undefined;
    }
    const rawSelection =
      this.returningSelection === "all"
        ? (getTableColumns(this.table) as Record<string, unknown>)
        : (this.returningSelection as Record<string, unknown>);
    return orderSelectionFields(rawSelection);
  }

  private compileWithWhere(whereCondition: SQL | undefined): CompiledQueryPayload {
    const base = new PgUpdateBuilder(this.table, this.session, this.dialect).set(
      this.values,
    );
    const filtered = whereCondition ? base.where(whereCondition) : base;
    if (this.returningSelection === "all") {
      return filtered.returning().toSQL();
    }
    if (this.returningSelection !== undefined) {
      return filtered.returning(this.returningSelection).toSQL();
    }
    return filtered.toSQL();
  }
}
