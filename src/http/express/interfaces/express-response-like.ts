export interface ExpressResponseLike {
  readonly headersSent: boolean;
  readonly writableEnded: boolean;
  setHeader(name: string, value: string): unknown;
  getHeader(name: string): number | string | string[] | undefined;
  status(code: number): ExpressResponseLike;
  json(body: unknown): unknown;
  once(event: "close", listener: () => void): unknown;
}
