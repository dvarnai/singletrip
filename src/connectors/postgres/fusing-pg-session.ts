import { entityKind } from "drizzle-orm";
import type { Query, TablesRelationalConfig } from "drizzle-orm";
import { PgSession } from "drizzle-orm/pg-core";
import type {
  PgDialect,
  PgPreparedQuery,
  PgQueryResultHKT,
  PgTransaction,
  PgTransactionConfig,
  PreparedQueryConfig,
  SelectedFieldsOrdered,
} from "drizzle-orm/pg-core";
import { InteractiveTransactionForbiddenError } from "../../core/errors/interactive-transaction-forbidden-error.ts";
import type { SingleTripCoordinator } from "../../core/single-trip-coordinator.ts";
import { FusingPgPreparedQuery } from "./fusing-pg-prepared-query.ts";
import type { PgQueryMetadata } from "./types/pg-query-metadata.ts";

export class FusingPgSession<
  TQueryResult extends PgQueryResultHKT = PgQueryResultHKT,
  TFullSchema extends Record<string, unknown> = Record<string, never>,
  TSchema extends TablesRelationalConfig = Record<string, never>,
> extends PgSession<TQueryResult, TFullSchema, TSchema> {
  public static override readonly [entityKind]: string = "FusingPgSession";
  private readonly coordinator: SingleTripCoordinator;

  public constructor(dialect: PgDialect, coordinator: SingleTripCoordinator) {
    super(dialect);
    this.coordinator = coordinator;
  }

  public override prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    _name: string | undefined,
    _isResponseInArrayMode: boolean,
    customResultMapper?: (
      rows: unknown[][],
      mapColumnValue?: (value: unknown) => unknown,
    ) => T["execute"],
    queryMetadata?: PgQueryMetadata,
  ): PgPreparedQuery<T> {
    return new FusingPgPreparedQuery<T>({
      coordinator: this.coordinator,
      query,
      fields,
      customResultMapper,
      metadata: queryMetadata,
    });
  }

  public override transaction<T>(
    _transaction: (tx: PgTransaction<TQueryResult, TFullSchema, TSchema>) => Promise<T>,
    _config?: PgTransactionConfig,
  ): Promise<T> {
    return Promise.reject(new InteractiveTransactionForbiddenError());
  }
}
