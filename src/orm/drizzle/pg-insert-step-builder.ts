import { SQL, getTableColumns, is, sql } from "drizzle-orm";
import type { Column } from "drizzle-orm";
import { PgInsertBuilder } from "drizzle-orm/pg-core";
import type {
  PgDialect,
  PgInsertValue,
  PgQueryResultHKT,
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
import type { PgConflictDoNothingOptions } from "./types/pg-conflict-do-nothing-options.ts";
import type { PgConflictDoUpdateOptions } from "./types/pg-conflict-do-update-options.ts";
import type { PgSelectedRow } from "./types/pg-selected-row.ts";

export class PgInsertStepBuilder<
  TTable extends PgTable,
  TResult = readonly never[],
> implements MutationStepDescriptor<TResult> {
  private readonly table: TTable;
  private readonly dialect: PgDialect;
  private readonly session: PgSession;
  private readonly rows: readonly PgInsertValue<TTable>[];
  private readonly returningSelection: SelectedFieldsFlat | "all" | undefined;
  private readonly conflictDoNothing: PgConflictDoNothingOptions | undefined;
  private readonly conflictDoUpdate: PgConflictDoUpdateOptions<TTable> | undefined;

  public constructor(options: {
    readonly table: TTable;
    readonly dialect: PgDialect;
    readonly session: PgSession;
    readonly rows: readonly PgInsertValue<TTable>[];
    readonly returningSelection?: SelectedFieldsFlat | "all" | undefined;
    readonly conflictDoNothing?: PgConflictDoNothingOptions | undefined;
    readonly conflictDoUpdate?: PgConflictDoUpdateOptions<TTable> | undefined;
  }) {
    this.table = options.table;
    this.dialect = options.dialect;
    this.session = options.session;
    this.rows = options.rows;
    this.returningSelection = options.returningSelection;
    this.conflictDoNothing = options.conflictDoNothing;
    this.conflictDoUpdate = options.conflictDoUpdate;
  }

  public onConflictDoNothing(
    config: PgConflictDoNothingOptions = {},
  ): PgInsertStepBuilder<TTable, TResult> {
    return new PgInsertStepBuilder<TTable, TResult>({
      table: this.table,
      dialect: this.dialect,
      session: this.session,
      rows: this.rows,
      returningSelection: this.returningSelection,
      conflictDoNothing: config,
    });
  }

  public onConflictDoUpdate(
    config: PgConflictDoUpdateOptions<TTable>,
  ): PgInsertStepBuilder<TTable, TResult> {
    return new PgInsertStepBuilder<TTable, TResult>({
      table: this.table,
      dialect: this.dialect,
      session: this.session,
      rows: this.rows,
      returningSelection: this.returningSelection,
      conflictDoUpdate: config,
    });
  }

  public returning(): PgInsertStepBuilder<TTable, TTable["$inferSelect"][]>;
  public returning<TSelection extends SelectedFieldsFlat>(
    fields: TSelection,
  ): PgInsertStepBuilder<TTable, PgSelectedRow<TSelection>[]>;
  public returning<TSelection extends SelectedFieldsFlat>(
    fields?: TSelection,
  ): PgInsertStepBuilder<TTable, TTable["$inferSelect"][] | PgSelectedRow<TSelection>[]> {
    return new PgInsertStepBuilder({
      table: this.table,
      dialect: this.dialect,
      session: this.session,
      rows: this.rows,
      returningSelection: fields ?? "all",
      conflictDoNothing: this.conflictDoNothing,
      conflictDoUpdate: this.conflictDoUpdate,
    });
  }

  public toMutationStepSpec(name: string): MutationStepSpec<TResult> {
    if (this.rows.length === 0) {
      throw new Error(`Insert step "${name}" requires at least one row in values().`);
    }

    const orderedFields = this.resolveOrderedReturning();
    const castModes = orderedFields ? computeColumnCastModes(orderedFields) : [];

    return {
      name,
      kind: "insert",
      unguardedQuery: this.compileUnguarded(),
      buildGuardedQuery: (guardPredicateSql: string) =>
        this.compileGuarded(guardPredicateSql),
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

  private compileUnguarded(): CompiledQueryPayload {
    let query = new PgInsertBuilder(this.table, this.session, this.dialect).values([
      ...this.rows,
    ]);
    query = this.applyConflictAndReturning(query);
    return query.toSQL();
  }

  private compileGuarded(guardPredicateSql: string): CompiledQueryPayload {
    const columns = getTableColumns(this.table) as Record<string, Column>;
    const colEntries = Object.entries(columns);
    const hasOmittedGeneratedDefault = colEntries.some(([key, col]) =>
      this.rows.some(
        (row) =>
          (row as Record<string, unknown>)[key] === undefined &&
          col.default === undefined &&
          col.defaultFn === undefined &&
          col.onUpdateFn === undefined,
      ),
    );

    if (!hasOmittedGeneratedDefault) {
      const selectUnion = this.buildFullTableGuardedSelect(colEntries, guardPredicateSql);
      let query = new PgInsertBuilder(this.table, this.session, this.dialect).select(
        selectUnion,
      );
      query = this.applyConflictAndReturning(query);
      return query.toSQL();
    }

    return this.buildPartialColumnsGuardedInsert(colEntries, guardPredicateSql);
  }

  private applyConflictAndReturning(
    base: ReturnType<PgInsertBuilder<TTable, PgQueryResultHKT>["values"]>,
  ): ReturnType<PgInsertBuilder<TTable, PgQueryResultHKT>["values"]> {
    let current = base;
    if (this.conflictDoNothing) {
      current = current.onConflictDoNothing({
        ...(this.conflictDoNothing.target !== undefined
          ? { target: this.conflictDoNothing.target }
          : {}),
        ...(this.conflictDoNothing.where !== undefined
          ? { where: this.conflictDoNothing.where }
          : {}),
      }) as typeof current;
    } else if (this.conflictDoUpdate) {
      current = current.onConflictDoUpdate({
        target: this.conflictDoUpdate.target,
        set: this.conflictDoUpdate.set,
        ...(this.conflictDoUpdate.targetWhere !== undefined
          ? { targetWhere: this.conflictDoUpdate.targetWhere }
          : {}),
        ...(this.conflictDoUpdate.setWhere !== undefined
          ? { setWhere: this.conflictDoUpdate.setWhere }
          : {}),
      }) as typeof current;
    }

    if (this.returningSelection === "all") {
      current = current.returning() as unknown as typeof current;
    } else if (this.returningSelection !== undefined) {
      current = current.returning(this.returningSelection) as unknown as typeof current;
    }
    return current;
  }

  private resolveColumnCellSql(
    row: Record<string, unknown>,
    key: string,
    col: Column,
  ): SQL {
    const raw = row[key];
    if (raw !== undefined) {
      return is(raw, SQL) ? raw : sql`${sql.param(raw, col)}`;
    }
    if (col.defaultFn !== undefined) {
      const generated = col.defaultFn();
      return is(generated, SQL) ? generated : sql`${sql.param(generated, col)}`;
    }
    if (col.default !== undefined) {
      return is(col.default, SQL) ? col.default : sql`${sql.param(col.default, col)}`;
    }
    if (col.onUpdateFn !== undefined) {
      const updated = col.onUpdateFn();
      return is(updated, SQL) ? updated : sql`${sql.param(updated, col)}`;
    }
    return sql`NULL`;
  }

  private buildFullTableGuardedSelect(
    colEntries: readonly [string, Column][],
    guardPredicateSql: string,
  ): SQL {
    const rowSelects = this.rows.map((row) => {
      const record = row as Record<string, unknown>;
      const cells = colEntries.map(([key, col]) =>
        this.resolveColumnCellSql(record, key, col),
      );
      return sql`SELECT ${sql.join(cells, sql`, `)} WHERE ${sql.raw(guardPredicateSql)}`;
    });
    return sql.join(rowSelects, sql` UNION ALL `);
  }

  private buildPartialColumnsGuardedInsert(
    colEntries: readonly [string, Column][],
    guardPredicateSql: string,
  ): CompiledQueryPayload {
    const activeCols = colEntries.filter(([key, col]) =>
      this.rows.some(
        (row) =>
          (row as Record<string, unknown>)[key] !== undefined ||
          col.defaultFn !== undefined ||
          col.default !== undefined ||
          col.onUpdateFn !== undefined,
      ),
    );

    const colIdentifiers = activeCols.map(([, col]) => sql.identifier(col.name));
    const rowSelects = this.rows.map((row) => {
      const record = row as Record<string, unknown>;
      const cells = activeCols.map(([key, col]) =>
        this.resolveColumnCellSql(record, key, col),
      );
      return sql`SELECT ${sql.join(cells, sql`, `)} WHERE ${sql.raw(guardPredicateSql)}`;
    });

    const returningFields = this.resolveOrderedReturning();
    const returningClause =
      returningFields && returningFields.length > 0
        ? sql` RETURNING ${sql.join(
            returningFields.map((entry) => sql`${entry.field}`),
            sql`, `,
          )}`
        : sql.empty();

    const fullSql = sql`INSERT INTO ${this.table} (${sql.join(colIdentifiers, sql`, `)}) ${sql.join(rowSelects, sql` UNION ALL `)}${returningClause}`;
    return this.dialect.sqlToQuery(fullSql);
  }
}
