import type { SchemaMetadataProvider } from "../interfaces/schema-metadata-provider.ts";
import type { BatchOptimizerOptions } from "./batch-optimizer-options.ts";
import type { TableOptimizerMetadata } from "./table-optimizer-metadata.ts";

export type SessionOptions = {
  /** Opt in only when concurrent direct writes are independent and may commit together. */
  readonly batchIndependentWrites?: boolean;
  /** Requires batchIndependentWrites. Selects may observe the pre-write snapshot. */
  readonly allowPreWriteSnapshotReads?: boolean;
  readonly maxRoundTrips?: number;
  readonly columnNameResolver?: (jsProperty: string) => string;
  readonly optimizer?: BatchOptimizerOptions;
  readonly schemaMetadata?:
    Readonly<Record<string, TableOptimizerMetadata>> | SchemaMetadataProvider;
};
