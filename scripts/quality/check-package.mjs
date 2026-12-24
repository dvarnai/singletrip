import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "../..");
const consumer = mkdtempSync(join(tmpdir(), "singletrip-consumer-"));
const npm = process.env.npm_execpath;

function run(args, cwd = consumer) {
  execFileSync(process.execPath, args, { cwd, stdio: "inherit" });
}

function installPackage() {
  run([npm, "pack", "--silent", "--pack-destination", consumer], root);
  const archive = readdirSync(consumer).find((name) => name.endsWith(".tgz"));
  if (!archive) {
    throw new Error("npm pack did not produce an archive.");
  }

  // Seed the consumer with only the locked production dependencies. This keeps
  // npm install offline without relying on a populated cache or symlink support.
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  for (const [location, pkg] of Object.entries(lock.packages)) {
    if (!location || pkg.dev || pkg.devOptional) {
      continue;
    }
    if (pkg.optional && !existsSync(join(root, location))) {
      continue;
    }
    cpSync(join(root, location), join(consumer, location), { recursive: true });
  }
  const dependencies = { singletrip: pathToFileURL(join(consumer, archive)).href };
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module", dependencies }),
  );
  run([npm, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"]);
}

function checkConsumer() {
  // Core, driver, platform and router imports must work without optional peers.
  run([
    "--input-type=module",
    "--eval",
    'for (const name of ["singletrip", "singletrip/pg", "singletrip/cloudflare", "singletrip/hono", "singletrip/itty", "singletrip/express"]) await import(name)',
  ]);
  for (const peer of ["typescript", "drizzle-orm"]) {
    const location = join("node_modules", peer);
    cpSync(join(root, location), join(consumer, location), { recursive: true });
  }
  for (const file of ["entrypoints.mts", "drizzle.mts"]) {
    copyFileSync(join(import.meta.dirname, "consumer", file), join(consumer, file));
  }
  const tsc = [
    join(root, "node_modules/typescript/bin/tsc"),
    "--strict",
    "--target",
    "ES2023",
    "--module",
    "NodeNext",
  ];
  run([...tsc, "--noEmit", "entrypoints.mts"]);
  // Drizzle's declarations also reference unrelated optional database drivers.
  run([...tsc, "--skipLibCheck", "drizzle.mts"]);
  run(["--import", "singletrip/register", "entrypoints.mts"]);
  run(["drizzle.mjs"]);
}

try {
  installPackage();
  checkConsumer();
  console.log("Packed consumer verified all nine ESM and TypeScript entrypoints.");
} finally {
  rmSync(consumer, { recursive: true, force: true, maxRetries: 3 });
}
