import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { analyzeSingleTripFusion } from "../src/compiler/index.ts";

const inputs = process.argv.slice(2);
const usage = "Usage: npm run --silent inspect:fusion -- <file.ts> [more files...]\n";

if (inputs.includes("--help")) {
  process.stdout.write(usage);
} else if (inputs.length === 0) {
  process.stderr.write(usage);
  process.exitCode = 2;
} else {
  const report = [];
  for (const input of inputs) {
    const fileName = resolve(input);
    try {
      const source = await readFile(fileName, "utf8");
      for (const entry of analyzeSingleTripFusion(source, { fileName })) {
        report.push(entry);
      }
    } catch (error) {
      process.stderr.write(`${input}: ${error.message}\n`);
      process.exitCode = 2;
    }
  }
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (!process.exitCode && report.some((entry) => entry.status === "rejected")) {
    process.exitCode = 1;
  }
}
