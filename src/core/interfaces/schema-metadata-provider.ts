import type { TableOptimizerMetadata } from "../types/table-optimizer-metadata.ts";

export interface SchemaMetadataProvider {
  extractSchemaMetadata(): Readonly<Record<string, TableOptimizerMetadata>>;
}
