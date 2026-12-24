import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const compilerIndexPath = path.resolve(scriptDir, "../../../../src/compiler/index.ts");

async function loadCompilerModule() {
  try {
    return await import(pathToFileURL(compilerIndexPath).href);
  } catch {
    return await import("singletrip/compiler");
  }
}

async function main() {
  const targetArg = process.argv[2];
  if (!targetArg) {
    process.stderr.write(
      "Usage: node .agents/skills/singletrip-debug/scripts/inspect-fused.mjs <file.ts>\n",
    );
    process.exitCode = 1;
    return;
  }

  const resolvedFile = path.resolve(process.cwd(), targetArg);
  const source = await readFile(resolvedFile, "utf8");
  const compilerMod = await loadCompilerModule();
  const { transformSingleTripFused, decodeSourceMapLines } = compilerMod;

  try {
    const result = transformSingleTripFused(source, {
      fileName: path.relative(process.cwd(), resolvedFile).replaceAll("\\", "/"),
      sourcemap: true,
    });

    if (!result.transformed) {
      process.stdout.write(
        `No @fused decorators or "use singletrip" directives transformed in ${targetArg}.\n`,
      );
      return;
    }

    process.stdout.write("=== Transformed Output ===\n");
    const genLines = result.code.split("\n");
    const decodedLines = result.map ? decodeSourceMapLines(result.map) : [];

    for (const [idx, lineText] of genLines.entries()) {
      const anchors = decodedLines[idx] ?? [];
      const firstAnchor = anchors[0];
      const mappingTag = firstAnchor
        ? `orig L${String(firstAnchor.origLine + 1)}:${String(firstAnchor.origCol + 1)}`
        : "synthetic";
      process.stdout.write(
        `${String(idx + 1).padStart(4, " ")} [${mappingTag.padEnd(13, " ")}] | ${lineText}\n`,
      );
    }
  } catch (error) {
    process.stderr.write("=== Compilation Blocked ===\n");
    if (error instanceof Error) {
      process.stderr.write(`${error.name}: ${error.message}\n`);
    } else {
      process.stderr.write(`${String(error)}\n`);
    }
    process.exitCode = 2;
  }
}

await main();
