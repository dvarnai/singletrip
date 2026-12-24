import assert from "node:assert/strict";
import { pgTable } from "drizzle-orm/pg-core";
import { primaryUuidV7 } from "singletrip/drizzle";

const projects = pgTable("projects", { id: primaryUuidV7() });
const id: string = projects.id.name;
assert.equal(id, "id");
assert.equal(projects.id.primary, true);
