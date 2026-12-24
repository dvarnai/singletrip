export interface PgCursorLike<TRow = unknown> {
  read(rowsCount: number): Promise<TRow[]>;
  close(): Promise<void>;
}
