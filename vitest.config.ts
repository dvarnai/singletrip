import path from "node:path";
import { defineConfig } from "vitest/config";
import { singleTripVitePlugin } from "./src/compiler/index.ts";

const runtimeEntry = path
  .resolve(import.meta.dirname, "src/index.ts")
  .replaceAll("\\", "/");

export default defineConfig({
  resolve: { alias: [{ find: /^singletrip$/u, replacement: runtimeEntry }] },
  plugins: [
    singleTripVitePlugin({
      runtimeImportSpecifier: runtimeEntry,
      exclude: /(?:^|[/\\])(?:node_modules|untransformed-[^/\\]+)(?:[/\\]|$)/u,
    }),
  ],
  test: {
    // Each integration suite owns a PostgreSQL container. Bound Docker concurrency
    // on high-core-count hosts so parallel database startups don't exhaust Docker.
    maxWorkers: 3,
    minWorkers: 1,
    hookTimeout: 90_000,
    testTimeout: 60_000,
  },
});
