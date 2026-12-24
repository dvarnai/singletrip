import path from "node:path";
import { defineConfig } from "vitest/config";
import { singleTripVitePlugin } from "./src/compiler/index.ts";
import config from "./tsconfig.json" with { type: "json" };

// Resolve package self-imports from source even when a previous dist/ exists.
const aliases = Object.entries(config.compilerOptions.paths).map(([name, [source]]) => {
  if (!source) {
    throw new Error(`Missing source alias for ${name}`);
  }
  return {
    find: new RegExp(`^${name}$`, "u"),
    replacement: path.resolve(import.meta.dirname, source).replaceAll("\\", "/"),
  };
});

export default defineConfig({
  resolve: { alias: aliases },
  plugins: [
    singleTripVitePlugin({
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
