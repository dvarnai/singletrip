import { entityKind, fillPlaceholders } from "drizzle-orm";
import type { Query } from "drizzle-orm";
import { PgPreparedQuery } from "drizzle-orm/pg-core";
import type { PreparedQueryConfig, SelectedFieldsOrdered } from "drizzle-orm/pg-core";
import type { SingleTripCoordinator } from "../../core/single-trip-coordinator.ts";
import { computeColumnCastModes, decodeSelectedRow } from "./pg-row-mapper.ts";
import type { PgQueryMetadata } from "./types/pg-query-metadata.ts";

function summarizeSqlLabel(sqlText: string): string {
  const normalized = sqlText.replace(/\s+/gu, " ").trim();
  const tableMatch = /\b(?:from|into|update)\s+"?([A-Za-z0-9_]+)"?/iu.exec(normalized);
  const verb = normalized.split(" ")[0]?.toLowerCase() ?? "query";
  return tableMatch?.[1] ? `${verb}:${tableMatch[1]}` : verb;
}

export class FusingPgPreparedQuery<
  T extends PreparedQueryConfig = PreparedQueryConfig,
> extends PgPreparedQuery<T> {
  public static override readonly [entityKind]: string = "FusingPgPreparedQuery";
  public joinsNotNullableMap?: Record<string, boolean>;

  private readonly coordinator: SingleTripCoordinator;
  private readonly fields: SelectedFieldsOrdered | undefined;
  private readonly customResultMapper:
    | ((rows: unknown[][], mapColumnValue?: (value: unknown) => unknown) => T["execute"])
    | undefined;
  private readonly metadata: PgQueryMetadata | undefined;

  public constructor(options: {
    readonly coordinator: SingleTripCoordinator;
    readonly query: Query;
    readonly fields: SelectedFieldsOrdered | undefined;
    readonly customResultMapper:
      | ((
          rows: unknown[][],
          mapColumnValue?: (value: unknown) => unknown,
        ) => T["execute"])
      | undefined;
    readonly metadata: PgQueryMetadata | undefined;
  }) {
    super(options.query, undefined, options.metadata, undefined);
    this.coordinator = options.coordinator;
    this.fields = options.fields;
    this.customResultMapper = options.customResultMapper;
    this.metadata = options.metadata;
  }

  public override execute(
    placeholderValues: Record<string, unknown> = {},
  ): Promise<T["execute"]> {
    const filledParams = fillPlaceholders(this.query.params, placeholderValues);
    const label = summarizeSqlLabel(this.query.sql);
    const isRead =
      this.metadata?.type === "select" ||
      (this.metadata === undefined &&
        (this.fields !== undefined || this.customResultMapper !== undefined));

    const castModes = this.fields ? computeColumnCastModes(this.fields) : undefined;
    const decode = (rows: readonly (readonly unknown[])[]): T["execute"] => {
      const mutableRows = rows.map((row) => [...row]);
      if (this.customResultMapper) {
        return this.customResultMapper(mutableRows);
      }
      if (!this.fields) {
        return mutableRows;
      }
      const fields = this.fields;
      return mutableRows.map((row) =>
        decodeSelectedRow(fields, row, this.joinsNotNullableMap),
      );
    };

    if (isRead) {
      return this.coordinator.enqueueRead<T["execute"]>({
        label,
        payload: { sql: this.query.sql, params: filledParams },
        ...(castModes ? { columnCastModes: castModes } : {}),
        decodeRows: decode,
      });
    }

    const payload = { sql: this.query.sql, params: filledParams };
    const hasReturning = Boolean(this.fields && this.fields.length > 0);
    return this.coordinator
      .mutate({
        steps: {
          [label]: {
            toMutationStepSpec: (name: string) => ({
              name,
              kind:
                this.metadata?.type === "delete"
                  ? "delete"
                  : this.metadata?.type === "update"
                    ? "update"
                    : "insert",
              unguardedQuery: payload,
              buildGuardedQuery: () => {
                throw new Error(
                  "Direct db writes cannot be combined with context guards; use session.mutate({ steps }) with session.step builders.",
                );
              },
              columnCastModes: castModes ?? [],
              hasReturning,
              decodeRows: decode,
            }),
          },
        },
      })
      .then((outcome) => {
        if (!outcome.ok) {
          throw new Error(
            `Context guard failed during direct mutation: ${outcome.failedGuards.join(", ")}`,
          );
        }
        return outcome.results[label];
      });
  }

  public all(placeholderValues: Record<string, unknown> = {}): Promise<unknown> {
    return this.execute(placeholderValues);
  }

  public isResponseInArrayMode(): boolean {
    return true;
  }
}
