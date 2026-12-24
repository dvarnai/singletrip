export type SourceMappedChunk = {
  readonly code: string;
  readonly lineMappings: readonly (number | null)[];
};
