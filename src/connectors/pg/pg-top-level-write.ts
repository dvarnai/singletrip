import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import type { PgDriverClient } from "./interfaces/pg-driver-client.ts";
import { pgTextTypes } from "./pg-text-rows.ts";

/** Per-query marker and command metadata for an unwrapped driver write. */
export class PgTopLevelWrite {
  public rowCount: number | undefined;

  public async execute(client: PgDriverClient, step: MutationStepSpec) {
    const { sql, params } = step.unguardedQuery;
    const result = await client.query({
      text: sql,
      values: params,
      ...(step.resultMode === "array" ? { rowMode: "array" } : {}),
      types: pgTextTypes,
    });
    this.rowCount = result.rowCount ?? result.rows.length;
    return result.rows;
  }
}
