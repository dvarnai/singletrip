import { attachCoordinatorSymbol } from "../../core/coordinator-symbol.ts";
import { InteractiveTransactionForbiddenError } from "../../core/errors/interactive-transaction-forbidden-error.ts";
import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { SingleTripCoordinator } from "../../core/single-trip-coordinator.ts";
import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import { extractCteStepId } from "../../core/symbolic-cte-proxy.ts";
import type { PgCursorLike } from "./interfaces/pg-cursor-like.ts";
import type { PgPoolClientLike } from "./interfaces/pg-pool-client-like.ts";
import type { PgPoolLike } from "./interfaces/pg-pool-like.ts";
import { PgBatchWrite } from "./pg-batch-write.ts";
import { guardPgDirectWrite } from "./pg-guarded-write.ts";
import { describePgStatement } from "./pg-sql-classifier.ts";
import { decodePgFields, pgTextTypes } from "./pg-text-rows.ts";
import { PgTopLevelWrite } from "./pg-top-level-write.ts";
import type { PgQueryConfig } from "./types/pg-query-config.ts";
import type { PgPoolQueryResult } from "./types/pg-pool-query-result.ts";
import type { PgQueryResult } from "./types/pg-query-result.ts";

function normalizePgCommand(verb: string): PgQueryResult["command"] {
  switch (verb) {
    case "INSERT":
    case "UPDATE":
    case "DELETE":
    case "MERGE":
    case "CALL":
    case "COMMIT":
    case "ROLLBACK":
      return verb;
    default:
      return "SELECT";
  }
}

function queryRestriction(
  statement: ReturnType<typeof describePgStatement>,
  pool: boolean,
  coordinator: SingleTripCoordinator,
) {
  if (pool && statement.command === "CALL") {
    return new UnsupportedCapabilityError(
      "postgresql",
      "CALL requires a direct session client",
    );
  }
  if (statement.kind === "transaction-control") {
    return new InteractiveTransactionForbiddenError();
  }
  if (statement.unsupported) {
    return new UnsupportedCapabilityError(
      "postgresql",
      "multiple statements or unsupported WITH syntax",
    );
  }
  if (statement.unsafeWithGuards && coordinator.hasUnverifiedContextGuards) {
    return new UnsupportedCapabilityError(
      "postgresql",
      "utility commands or SELECT INTO with pending context guards",
    );
  }
  return undefined;
}

function isPgCursorLike(value: unknown): value is PgCursorLike {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as { readonly read?: unknown; readonly close?: unknown };
  return typeof candidate.read === "function" && typeof candidate.close === "function";
}

function buildQueryResult<TRow>(
  rows: readonly unknown[],
  command: PgQueryResult["command"],
  types?: PgQueryConfig["types"],
  affected?: number,
): PgQueryResult<TRow> {
  const preservedRows =
    extractCteStepId(rows) !== null
      ? (rows as unknown as TRow[])
      : (decodePgFields(rows, types) as TRow[]);
  return {
    rows: preservedRows,
    rowCount: affected ?? rows.length,
    command,
    oid: 0,
    fields: [],
  };
}

export class SingleTripPgClient {
  private readonly coordinator: SingleTripCoordinator;

  public constructor(coordinator: SingleTripCoordinator) {
    this.coordinator = coordinator;
    attachCoordinatorSymbol(this, coordinator);
  }

  public query<TRow = Record<string, unknown>>(
    queryTextOrConfig: string | PgQueryConfig,
    valuesOrCallback?:
      readonly unknown[] | ((error: Error | null, result?: PgQueryResult<TRow>) => void),
    maybeCallback?: (error: Error | null, result?: PgQueryResult<TRow>) => void,
  ): Promise<PgQueryResult<TRow>> {
    const callback =
      typeof valuesOrCallback === "function"
        ? valuesOrCallback
        : typeof maybeCallback === "function"
          ? maybeCallback
          : undefined;

    const explicitValues = Array.isArray(valuesOrCallback)
      ? (valuesOrCallback as readonly unknown[])
      : undefined;

    const config: PgQueryConfig =
      typeof queryTextOrConfig === "string"
        ? {
            text: queryTextOrConfig,
            ...(explicitValues ? { values: explicitValues } : {}),
          }
        : {
            ...queryTextOrConfig,
            ...(explicitValues ? { values: explicitValues } : {}),
          };

    const promise = this.executeConfig<TRow>(config);
    if (callback) {
      promise.then(
        (result) => {
          callback(null, result);
        },
        (error: unknown) => {
          callback(error instanceof Error ? error : new Error(String(error)));
        },
      );
    }
    return promise;
  }

  public asPgPool(): PgPoolLike {
    const poolFacade: PgPoolLike = {
      options: {},
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
      connect: () => Promise.resolve(this.createLeasedPoolClient()),
      query: <TRow = Record<string, unknown>>(
        queryTextOrConfig: string | PgQueryConfig,
        values?: readonly unknown[],
      ) => this.poolQuery<TRow>(queryTextOrConfig, values),
      end: () => Promise.resolve(),
      on: () => poolFacade,
    };
    attachCoordinatorSymbol(poolFacade, this.coordinator);
    return poolFacade;
  }

  private poolQuery<TRow>(
    input: string | PgQueryConfig,
    values: readonly unknown[] | undefined,
  ): Promise<PgPoolQueryResult<TRow>> {
    return this.executeConfig<TRow>(
      {
        ...(typeof input === "string" ? { text: input } : input),
        ...(values ? { values } : {}),
      },
      true,
    );
  }

  private createLeasedPoolClient(): PgPoolClientLike {
    const releaseLease = this.coordinator.beginClientLease();
    const leasedQuery = (<TRow = Record<string, unknown>>(
      queryOrCursor: string | PgQueryConfig | PgCursorLike<TRow>,
      values?: readonly unknown[],
    ): Promise<PgPoolQueryResult<TRow>> | PgCursorLike<TRow> => {
      releaseLease();
      if (isPgCursorLike(queryOrCursor)) {
        throw new UnsupportedCapabilityError("postgresql", "streaming-cursors");
      }
      return this.poolQuery<TRow>(queryOrCursor, values);
    }) as PgPoolClientLike["query"];

    return {
      query: leasedQuery,
      release: () => {
        releaseLease();
      },
    };
  }

  private refuseQuery(error: Error): Promise<never> {
    if (this.coordinator.batchesIndependentWrites && !this.coordinator.isInsideFusePlan) {
      return this.coordinator.enqueueIndependentWrite<never>(error);
    }
    this.coordinator.recordDriverRejection(error);
    throw error;
  }

  private executeConfig<TRow>(
    config: PgQueryConfig,
    pool: true,
  ): Promise<PgPoolQueryResult<TRow>>;
  private executeConfig<TRow>(config: PgQueryConfig): Promise<PgQueryResult<TRow>>;
  private async executeConfig<TRow>(
    config: PgQueryConfig,
    pool = false,
  ): Promise<PgQueryResult<TRow>> {
    const statement = describePgStatement(config.text);
    const refused = queryRestriction(statement, pool, this.coordinator);
    if (refused) {
      return this.refuseQuery(refused);
    }

    const params = config.values ?? [];
    const { label, topLevel, hasReturning } = statement;
    const resultMode = config.rowMode === "array" ? "array" : "object";
    const verb = normalizePgCommand(statement.command);

    if (statement.kind === "read") {
      return this.coordinator.enqueueRead<PgQueryResult<TRow>>({
        label,
        payload: { sql: config.text, params },
        resultMode,
        driverOptions: { types: pgTextTypes },
        decodeRows: (rows) => buildQueryResult<TRow>(rows, verb, config.types),
      });
    }

    const fused = this.coordinator.isInsideFusePlan;
    if (topLevel && fused) {
      return this.refuseQuery(
        new UnsupportedCapabilityError(
          "postgresql",
          "WITH writes, MERGE and CALL in a fused plan",
        ),
      );
    }
    const automatic =
      !fused &&
      (this.coordinator.batchesIndependentWrites ||
        this.coordinator.hasUnverifiedContextGuards);
    const payload = { sql: config.text, params: automatic ? params.slice() : params };
    const direct = topLevel ? new PgTopLevelWrite() : undefined;
    const batch = automatic && !topLevel ? new PgBatchWrite() : undefined;
    const step: MutationStepSpec<PgQueryResult<TRow>> = {
      name: label,
      kind: verb === "DELETE" ? "delete" : verb === "UPDATE" ? "update" : "insert",
      unguardedQuery: payload,
      buildGuardedQuery: (predicate) => guardPgDirectWrite(step, predicate),
      resultMode,
      driverOptions: {
        types: pgTextTypes,
        singletripTopLevel: direct,
        singletripBatch: batch,
      },
      columnCastModes: [],
      hasReturning,
      decodeRows: (rows) =>
        buildQueryResult<TRow>(
          rows,
          verb,
          config.types,
          direct?.rowCount ?? batch?.rowCount,
        ),
    };
    if (automatic) {
      return this.coordinator.enqueueIndependentWrite(step);
    }
    const outcome = await this.coordinator.mutate(
      {
        steps: { [label]: { toMutationStepSpec: () => step } },
      },
      "writes",
    );

    if (!outcome.ok) {
      throw new Error(
        `Guard failed during direct driver write: ${outcome.failedGuards.join(", ")}`,
      );
    }
    return outcome.results[label] ?? buildQueryResult<TRow>([], verb);
  }
}
