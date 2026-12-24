export interface PgDriverClient {
  query(config: {
    readonly text: string;
    readonly values?: readonly unknown[];
    readonly rowMode?: "array";
    readonly types?: {
      readonly getTypeParser: (
        typeId: number,
        format?: "text" | "binary",
      ) => (value: string) => unknown;
    };
  }): Promise<{
    readonly rows: readonly unknown[];
    readonly rowCount?: number | null;
    readonly command?: string;
  }>;
}
