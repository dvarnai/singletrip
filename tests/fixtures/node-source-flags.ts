// The earliest supported Node releases need an explicit flag for direct
// imports of checkout .ts files. Installed entrypoints are compiled ESM.
export const nodeSourceFlags = process.features.typescript
  ? []
  : ["--experimental-strip-types"];
