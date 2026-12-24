export type PgQueryConfig = {
  readonly name?: string;
  readonly text: string;
  readonly values?: readonly unknown[];
  readonly rowMode?: "array";
  readonly types?: {
    readonly getTypeParser: (
      typeId: number,
      format?: "text" | "binary",
    ) => (value: string) => unknown;
  };
};
