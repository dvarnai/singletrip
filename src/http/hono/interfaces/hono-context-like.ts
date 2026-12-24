export interface HonoContextLike {
  readonly req: {
    readonly raw: Request;
    header(name: string): string | undefined;
  };
  error: Error | undefined;
  res: Response;
}
