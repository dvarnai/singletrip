export type BundlerPluginOptions = {
  readonly include?: RegExp;
  readonly exclude?: RegExp;
  readonly runtimeImportSpecifier?: string;
  readonly sourcemap?: boolean;
};
