import type { SQL, Table } from "drizzle-orm";

export interface SelectableDrizzleDatabase {
  select(): {
    from(table: Table): {
      where(condition: SQL | undefined): PromiseLike<readonly unknown[]>;
    };
  };
}
