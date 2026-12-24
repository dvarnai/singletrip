import type { CoalescingSessionLike } from "./interfaces/coalescing-session-like.ts";
import type { CoalescedBatchLoader } from "./types/coalesced-batch-loader.ts";

export abstract class CoalescingRepository<
  TRow,
  TId,
  TSession extends CoalescingSessionLike = CoalescingSessionLike,
> {
  protected readonly session: TSession;
  private readonly repositoryName: string;

  public constructor(session: TSession, repositoryName: string) {
    if (!repositoryName.trim()) {
      throw new Error("Repository name cannot be empty.");
    }
    this.session = session;
    this.repositoryName = repositoryName;
  }

  public findById(id: TId): Promise<TRow | null> {
    return this.coalesceBy("byId", id, (ids) => this.loadByIds(ids));
  }

  public async findByIds(ids: readonly TId[]): Promise<readonly TRow[]> {
    if (ids.length === 0) {
      return [];
    }
    const wrapped = await Promise.all(
      ids.map(async (id) => ({ row: await this.findById(id) })),
    );
    const found: TRow[] = [];
    for (const entry of wrapped) {
      if (entry.row !== null) {
        found.push(entry.row);
      }
    }
    return found;
  }

  protected coalesceBy<TKey, TValue>(
    loaderName: string,
    key: TKey,
    loader: CoalescedBatchLoader<TKey, TValue>,
  ): Promise<TValue | null> {
    return this.session.coalesce(`${this.repositoryName}:${loaderName}`, key, loader);
  }

  protected abstract loadByIds(ids: readonly TId[]): Promise<ReadonlyMap<TId, TRow>>;
}
