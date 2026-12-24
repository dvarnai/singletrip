export type SessionOptions = {
  readonly maxRoundTrips?: number;
  readonly columnNameResolver?: (jsProperty: string) => string;
};
