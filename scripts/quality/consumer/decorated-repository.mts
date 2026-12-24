import { barrier, CoalescingRepository, replayable } from "singletrip";
import type { SingleTripSession } from "singletrip";
import type { SingleTripPgClient } from "singletrip/pg";

export const notifications: number[] = [];

@replayable
export class Catalog extends CoalescingRepository<
  { id: number },
  number,
  SingleTripSession<SingleTripPgClient>
> {
  protected override async loadByIds(keys: readonly number[]) {
    const result = await this.session.db.query<{ id: number }>(
      "SELECT id FROM items WHERE id = ANY($1)",
      [keys],
    );
    return new Map(result.rows.map((row) => [row.id, row]));
  }

  @replayable
  public async available(id: number) {
    const result = await this.session.db.query<{ stock: number }>(
      "SELECT stock FROM inventory WHERE id = $1",
      [id],
    );
    return result.rows[0]?.stock ?? 0;
  }

  @replayable({ writes: true })
  public async reserve(id: number) {
    const result = await this.session.db.query<{ stock: number }>(
      "UPDATE inventory SET stock = stock - 1 WHERE id = $1 RETURNING stock",
      [id],
    );
    return result.rows[0]?.stock ?? 0;
  }

  @barrier
  public async notify(stock: number) {
    notifications.push(stock);
  }
}
