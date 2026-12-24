export interface EsbuildPluginBuild {
  onLoad(
    options: { readonly filter: RegExp },
    callback: (args: { readonly path: string }) => Promise<{
      readonly contents: string;
      readonly loader: "ts" | "tsx" | "js" | "jsx";
    } | null>,
  ): void;
}
