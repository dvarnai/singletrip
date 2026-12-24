export interface PgQueryableClient {
  query(config: {
    readonly text: string;
    readonly values?: readonly unknown[];
    readonly rowMode: "array";
    readonly types?: {
      readonly getTypeParser: (
        typeId: number,
        format?: "text" | "binary",
      ) => (value: string) => unknown;
    };
  }): Promise<{ readonly rows: readonly (readonly unknown[])[] }>;
}
