import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";

// Keep this metric identical to check-architecture.mjs, including how block
// comments and the braces of a function body contribute to its line count.
function meaningfulLineCount(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .split("\n")
    .filter((line) => line.trim() && !line.trim().startsWith("//")).length;
}

async function* sourceFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* sourceFiles(file);
    } else if (entry.isFile() && file.endsWith(".ts")) {
      yield file;
    }
  }
}

const linter = new Linter();
const config = {
  files: ["**/*.ts"],
  languageOptions: { parser: tseslint.parser },
  linterOptions: { noInlineConfig: true },
  // Report every code path in this isolated Linter. The actual quality gate
  // still runs with the repository's normal maximum and type-aware rules.
  rules: { complexity: ["error", 0] },
};

function bodyAt(source, name, line, column) {
  // ESLint points to a method's key, a function's head or the arrow token.
  // Resolve the corresponding TypeScript body so parentheses are counted just
  // as they are by the architecture check, including concise arrow bodies.
  const index = source.getIndexFromLoc({ line, column: column - 1 });
  let node = source.getNodeByRangeIndex(index);
  while (node) {
    if (name === "Class field initializer") {
      if (node.type === "PropertyDefinition") {
        return source.getText(node.value);
      }
    } else if (node.type === "StaticBlock") {
      return source.getText(node);
    } else {
      const target = node.value?.body ? node.value : node;
      const tsNode = source.parserServices.esTreeNodeToTSNodeMap.get(target);
      if (tsNode?.body && target.body) {
        return tsNode.body.getText();
      }
    }
    node = node.parent;
  }
  throw new Error(`Missing function body at ${line}:${column}`);
}

export function measureModule(file, text) {
  const results = linter.verify(text, config, { filename: file });
  const source = linter.getSourceCode();
  const functions = results.map(({ ruleId, message, line, column }) => {
    const match = /^(.*) has a complexity of (\d+)\. Maximum allowed is 0\.$/su.exec(
      message,
    );
    // Never silently omit parsing failures or unexpected ESLint output.
    if (ruleId !== "complexity" || !match) {
      throw new Error(`${file}:${line}:${column} ${message}`);
    }
    const name = match[1];
    return {
      file,
      line,
      column,
      name,
      complexity: Number(match[2]),
      lines: meaningfulLineCount(bodyAt(source, name, line, column)),
    };
  });
  const module = {
    file,
    lines: meaningfulLineCount(text),
    functionCount: functions.length,
    maxComplexity: Math.max(0, ...functions.map((fn) => fn.complexity)),
  };
  return { module, functions };
}

function byPath(left, right) {
  return left.file < right.file ? -1 : left.file > right.file ? 1 : 0;
}

async function audit(top) {
  const modules = [];
  const functions = [];
  for await (const file of sourceFiles("src")) {
    const result = measureModule(file, await readFile(file, "utf8"));
    modules.push(result.module);
    functions.push(...result.functions);
  }
  modules.sort((a, b) => b.lines - a.lines || byPath(a, b));
  functions.sort(
    (a, b) =>
      b.complexity - a.complexity ||
      b.lines - a.lines ||
      byPath(a, b) ||
      a.line - b.line ||
      a.column - b.column,
  );
  return {
    moduleCount: modules.length,
    functionCount: functions.length,
    modules: modules.slice(0, top),
    functions: functions.slice(0, top),
  };
}

function format(report) {
  return [
    `Audited ${report.moduleCount} production modules and ${report.functionCount} functions (including implicit class functions).`,
    "",
    "Largest production modules",
    "Lines  Functions  Peak complexity  File",
    ...report.modules.map(
      (m) =>
        `${String(m.lines).padStart(5)}  ${String(m.functionCount).padStart(9)}  ${String(m.maxComplexity).padStart(15)}  ${m.file}`,
    ),
    "",
    "Highest cyclomatic complexity",
    "Score  Body lines  Function and location",
    ...report.functions.map(
      (f) =>
        `${String(f.complexity).padStart(5)}  ${String(f.lines).padStart(10)}  ${f.name} (${f.file}:${f.line}:${f.column})`,
    ),
  ].join("\n");
}

async function main(args) {
  let json = false;
  let top = 10;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--json") {
      json = true;
    } else if (args[i] === "--top" && /^[1-9]\d*$/u.test(args[i + 1])) {
      top = Number(args[++i]);
      if (!Number.isSafeInteger(top)) {
        throw new Error("--top requires a positive safe integer.");
      }
    } else {
      throw new Error("Usage: npm run audit:complexity -- [--top N] [--json]");
    }
  }
  const report = await audit(top);
  console.log(json ? JSON.stringify(report, null, 2) : format(report));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
