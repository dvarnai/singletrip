import path from "node:path";
import { defineConfig } from "vitest/config";
import { singleTripVitePlugin } from "./src/compiler/index.ts";

const runtimeEntry = path
  .resolve(import.meta.dirname, "src/index.ts")
  .replaceAll("\\", "/");

export default defineConfig({
  plugins: [
    singleTripVitePlugin({
      runtimeImportSpecifier: runtimeEntry,
      exclude: /(?:^|[/\\])(?:node_modules|untransformed-[^/\\]+)(?:[/\\]|$)/u,
    }),
  ],
  test: {
    hookTimeout: 90_000,
    testTimeout: 60_000,
  },
});
