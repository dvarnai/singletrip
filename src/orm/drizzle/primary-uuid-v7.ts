import type { HasDefault, NotNull } from "drizzle-orm";
import { uuid } from "drizzle-orm/pg-core";
import type { PgUUIDBuilderInitial } from "drizzle-orm/pg-core";
import { generateUuidV7 } from "../../core/uuid-v7.ts";

export function primaryUuidV7<TName extends string = "id">(
  columnName?: TName,
): HasDefault<NotNull<PgUUIDBuilderInitial<TName>>> {
  const resolvedName = (columnName ?? "id") as TName;
  return uuid(resolvedName)
    .primaryKey()
    .$defaultFn(() => generateUuidV7());
}
