import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SOURCE_ROOTS = ["src", "tests"];
const REQUIRED_DOC_FILES = [
  "AGENTS.md",
  "README.md",
  "docs/README.md",
  "docs/api.md",
  "docs/architecture.md",
  "docs/semantic-contract.md",
  "docs/complexity-audit.md",
  "docs/batch-query-optimizer.md",
  "docs/benchmarking.md",
  "docs/cross-await-fusion.md",
  "docs/debugging-and-sourcemaps.md",
  "docs/eliminating-waterfalls.md",
  "docs/mutations-and-guarded-ctes.md",
  "docs/auth-and-middleware.md",
  "docs/http-frameworks.md",
  "docs/client-side-ids.md",
  "docs/cloudflare-hyperdrive.md",
];
const PUBLIC_ENTRYPOINTS = {
  ".": "src/index.ts",
  "./pg": "src/connectors/pg/index.ts",
  "./drizzle": "src/orm/drizzle/index.ts",
  "./cloudflare": "src/platforms/cloudflare/index.ts",
  "./hono": "src/http/hono/index.ts",
  "./itty": "src/http/itty/index.ts",
  "./express": "src/http/express/index.ts",
  "./compiler": "src/compiler/index.ts",
  "./register": "src/compiler/register.ts",
};

async function checkEntrypoints(root) {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const config = JSON.parse(await readFile(path.join(root, "tsconfig.json"), "utf8"));
  const paths = config.compilerOptions.paths ?? {};
  const findings = [];
  const report = (file, message) =>
    findings.push({ file, line: 1, rule: "entrypoint-path", message });
  const specifiers = new Set();
  for (const [key, source] of Object.entries(PUBLIC_ENTRYPOINTS)) {
    const name = key.replace(/^\./u, manifest.name);
    specifiers.add(name);
    const base = source.replace(/^src\//u, "./dist/").replace(/\.ts$/u, "");
    const target = manifest.exports?.[key];
    if (target?.import !== base + ".js" || target?.types !== base + ".d.ts") {
      report(
        "package.json",
        `Export ${key} must publish the JS and types for ${source}.`,
      );
    }
    // A previous build can hide missing source paths by satisfying self-imports from dist.
    const aliases = paths[name];
    if (aliases?.length !== 1 || aliases[0] !== "./" + source) {
      report("tsconfig.json", `Map ${name} directly to ./${source} for clean checkouts.`);
    }
  }
  for (const key of Object.keys(manifest.exports ?? {})) {
    if (!Object.hasOwn(PUBLIC_ENTRYPOINTS, key)) {
      report(
        "package.json",
        `Include export ${key} in PUBLIC_ENTRYPOINTS and its documentation checks.`,
      );
    }
  }
  for (const name of Object.keys(paths)) {
    if (
      (name === manifest.name || name.startsWith(manifest.name + "/")) &&
      !specifiers.has(name)
    ) {
      report("tsconfig.json", `Path ${name} has no matching public export.`);
    }
  }
  return findings;
}

function isTypeOwner(file) {
  return /\/(?:types|interfaces)\//u.test(file);
}

function isTest(file) {
  return file.startsWith("tests/");
}

function isPgConnector(file) {
  return file.startsWith("src/connectors/pg/");
}

function isDrizzleOrmLayer(file) {
  return file.startsWith("src/orm/drizzle/");
}

function location(file, source, node, rule, message) {
  return {
    file,
    line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    rule,
    message,
  };
}

function meaningfulLineCount(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .split("\n")
    .filter((line) => line.trim() && !line.trim().startsWith("//")).length;
}

async function filesIn(root, directory) {
  const entries = await readdir(path.join(root, directory), { withFileTypes: true });
  const groups = await Promise.all(
    entries.map(async (entry) => {
      const name = path.posix.join(directory, entry.name);
      if (entry.isDirectory()) {
        return filesIn(root, name);
      }
      return /\.ts$/u.test(name) ? [name] : [];
    }),
  );
  return groups.flat().sort();
}

function checkLayerImport(file, specifier, node, report) {
  if (specifier === "pg" && !isPgConnector(file) && !isTest(file)) {
    report(
      node,
      "driver-boundary",
      "Direct node-postgres (pg) imports belong strictly inside src/connectors/pg/.",
    );
  }

  if (
    (specifier === "drizzle-orm" || specifier.startsWith("drizzle-orm/")) &&
    !isDrizzleOrmLayer(file) &&
    !isTest(file)
  ) {
    report(
      node,
      "orm-boundary",
      "Drizzle ORM imports belong strictly inside src/orm/drizzle/; core, connectors, platforms, and HTTP layers must stay 100% ORM-agnostic.",
    );
  }

  if (
    file.startsWith("src/http/") &&
    (specifier === "hono" ||
      specifier.startsWith("hono/") ||
      specifier === "itty-router" ||
      specifier.startsWith("itty-router/") ||
      specifier === "express" ||
      specifier.startsWith("express/"))
  ) {
    report(
      node,
      "http-adapter-zero-dep",
      "HTTP framework adapters in src/http/ must stay structurally typed without hard runtime router imports.",
    );
  }

  if (specifier === "typescript" && !file.startsWith("src/compiler/") && !isTest(file)) {
    report(
      node,
      "compiler-boundary",
      "The TypeScript compiler dependency belongs strictly inside src/compiler/ so runtime Worker bundles carry zero compiler weight.",
    );
  }

  if (!specifier.startsWith(".")) {
    return;
  }
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(file), specifier),
  );

  if (
    !file.startsWith("src/compiler/") &&
    !isTest(file) &&
    resolved.startsWith("src/compiler/")
  ) {
    report(
      node,
      "compiler-boundary",
      "Runtime layers (core, connectors, ORM, platforms, HTTP) cannot depend on the build-time src/compiler/ layer.",
    );
  }

  if (
    file.startsWith("src/compiler/") &&
    (resolved.startsWith("src/connectors/") ||
      resolved.startsWith("src/orm/") ||
      resolved.startsWith("src/platforms/") ||
      resolved.startsWith("src/http/"))
  ) {
    report(
      node,
      "layer-boundary",
      "Build-time compiler layer (src/compiler/) must stay ORM-agnostic, driver-agnostic, and platform-agnostic (only src/core/ contracts allowed).",
    );
  }

  if (
    file.startsWith("src/core/") &&
    (resolved.startsWith("src/connectors/") ||
      resolved.startsWith("src/orm/") ||
      resolved.startsWith("src/platforms/") ||
      resolved.startsWith("src/http/"))
  ) {
    report(
      node,
      "layer-boundary",
      "Core layer cannot depend on connectors, ORM layers, platforms, or HTTP adapters.",
    );
  }

  if (
    file.startsWith("src/connectors/") &&
    (resolved.startsWith("src/orm/") ||
      resolved.startsWith("src/platforms/") ||
      resolved.startsWith("src/http/"))
  ) {
    report(
      node,
      "layer-boundary",
      "Database driver connectors cannot depend on ORM layers, platform layers, or HTTP adapters.",
    );
  }

  if (
    file.startsWith("src/platforms/") &&
    (resolved.startsWith("src/orm/") || resolved.startsWith("src/http/"))
  ) {
    report(
      node,
      "layer-boundary",
      "Platform integrations (such as Cloudflare/Hyperdrive) must stay ORM-agnostic and HTTP-router-agnostic.",
    );
  }

  if (
    file.startsWith("src/orm/") &&
    (resolved.startsWith("src/platforms/") || resolved.startsWith("src/http/"))
  ) {
    report(
      node,
      "layer-boundary",
      "ORM layers cannot depend on platform layers or HTTP adapters.",
    );
  }

  if (
    file.startsWith("src/http/") &&
    (resolved.startsWith("src/connectors/") ||
      resolved.startsWith("src/orm/") ||
      resolved.startsWith("src/platforms/"))
  ) {
    report(
      node,
      "layer-boundary",
      "HTTP framework adapters must stay ORM-agnostic, dialect-agnostic, and platform-agnostic.",
    );
  }
}

function inspectSource(file, text) {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const findings = [];
  const imports = [];
  let namedTypes = 0;
  const report = (node, rule, message) =>
    findings.push(location(file, source, node, rule, message));

  if (isPgConnector(file) && /hyperdrive/iu.test(text)) {
    report(
      source,
      "platform-leak",
      "Keep Hyperdrive and Cloudflare specifics in src/platforms/cloudflare/, out of src/connectors/pg/.",
    );
  }

  if (isPgConnector(file) && /drizzle/iu.test(text)) {
    report(
      source,
      "orm-leak",
      "Keep Drizzle specifics in src/orm/drizzle/, out of the ORM-agnostic src/connectors/pg/ engine.",
    );
  }

  const visit = (node) => {
    if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      namedTypes++;
      if (!isTypeOwner(file) && !isTest(file)) {
        report(
          node,
          "type-owner",
          "Move named declarations into the owning types/ or interfaces/ directory.",
        );
      }
      if (isTypeOwner(file) && !isTest(file)) {
        const owner = ts.isInterfaceDeclaration(node) ? "interfaces" : "types";
        if (!file.includes(`/${owner}/`)) {
          report(
            node,
            "declaration-owner",
            `Move this declaration into ${owner}/; use type aliases for data shapes and interfaces for contracts.`,
          );
        }
      }
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push(node.moduleSpecifier.text);
      checkLayerImport(file, node.moduleSpecifier.text, node, report);
    }
    if (
      isTest(file) &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "only" || node.expression.name.text === "skip")
    ) {
      report(
        node,
        "test-bypass",
        "Focused and unconditionally skipped tests cannot be committed.",
      );
    }
    const suiteDeclaration =
      isTest(file) &&
      node.parent &&
      ts.isCallExpression(node.parent) &&
      /^(?:describe|suite)(?:\.(?:each|concurrent|sequential))?$/u.test(
        node.parent.expression.getText(source),
      );
    if (ts.isFunctionLike(node) && node.body && !suiteDeclaration) {
      const lines = meaningfulLineCount(node.body.getText(source));
      if (lines > 100) {
        report(
          node,
          "function-size",
          `Split this ${String(lines)}-line function; the limit is 100.`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(source);

  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    text,
  );
  for (
    let token = scanner.scan();
    token !== ts.SyntaxKind.EndOfFileToken;
    token = scanner.scan()
  ) {
    if (
      [
        ts.SyntaxKind.SingleLineCommentTrivia,
        ts.SyntaxKind.MultiLineCommentTrivia,
      ].includes(token) &&
      /eslint-disable|@ts-(?:ignore|nocheck)|(?:istanbul|c8|v8)\s+ignore/u.test(
        scanner.getTokenText(),
      )
    ) {
      report(
        source,
        "quality-suppression",
        "Do not suppress type, lint, or coverage checks; fix the owning code.",
      );
    }
  }

  if (namedTypes > 1 && !isTest(file)) {
    report(
      source,
      "one-type-per-file",
      "Use one named type/interface declaration per file.",
    );
  }
  const meaningfulLines = meaningfulLineCount(text);
  const limit = isTest(file) ? 600 : 400;
  if (meaningfulLines > limit) {
    report(
      source,
      "module-size",
      `Split this ${String(meaningfulLines)}-line module; the limit is ${String(limit)}.`,
    );
  }
  return { findings, imports };
}

function extractRuntimeExports(file, text) {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const exportedNames = [];
  for (const statement of source.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        if (!element.isTypeOnly) {
          exportedNames.push({
            name: element.name.text,
            line: source.getLineAndCharacterOfPosition(element.getStart(source)).line + 1,
          });
        }
      }
    }
  }
  return exportedNames;
}

async function checkDocumentation(root) {
  const findings = [];
  const docContents = new Map();

  for (const docFile of REQUIRED_DOC_FILES) {
    const fullPath = path.join(root, docFile);
    try {
      const content = await readFile(fullPath, "utf8");
      if (content.trim().length < 80) {
        findings.push({
          file: docFile,
          line: 1,
          rule: "doc-empty",
          message: "Required documentation file must contain substantive guidance.",
        });
      }
      docContents.set(docFile, content);
    } catch {
      findings.push({
        file: docFile,
        line: 1,
        rule: "doc-missing",
        message: "Required documentation file is missing.",
      });
    }
  }

  for (const [docFile, content] of docContents.entries()) {
    const linkPattern = /\[[^\]]+\]\((\.[^)#]+)(?:#[^)]+)?\)/gu;
    for (const match of content.matchAll(linkPattern)) {
      const relativeTarget = match[1];
      if (!relativeTarget) {
        continue;
      }
      const resolved = path.resolve(root, path.dirname(docFile), relativeTarget);
      try {
        await access(resolved);
      } catch {
        const prefix = content.slice(0, match.index);
        const line = prefix.split("\n").length;
        findings.push({
          file: docFile,
          line,
          rule: "doc-broken-link",
          message: `Broken relative documentation link "${relativeTarget}".`,
        });
      }
    }
  }

  const fusionSuite = await readFile(
    path.join(root, "tests/integration/cross-await-fused.test.ts"),
    "utf8",
  );
  const example = /^async function kyselyDebitWithDirective\([\s\S]*?^\}/mu.exec(
    fusionSuite.replaceAll("\r\n", "\n"),
  )?.[0];
  const fusionGuide = docContents
    .get("docs/cross-await-fusion.md")
    ?.replaceAll("\r\n", "\n");
  if (!example || !fusionGuide?.includes("\n" + example + "\n")) {
    findings.push({
      file: "docs/cross-await-fusion.md",
      line: 1,
      rule: "doc-example",
      message:
        "Keep the Kysely example in the compiler guide in sync with kyselyDebitWithDirective in the PostgreSQL integration suite.",
    });
  }

  const combinedDocs = [...docContents.values()].join("\n");
  for (const entrypoint of Object.values(PUBLIC_ENTRYPOINTS)) {
    const sourceText = await readFile(path.join(root, entrypoint), "utf8");
    for (const exported of extractRuntimeExports(entrypoint, sourceText)) {
      const wordRegex = new RegExp(`\\b${exported.name}\\b`, "u");
      if (!wordRegex.test(combinedDocs)) {
        findings.push({
          file: entrypoint,
          line: exported.line,
          rule: "undocumented-export",
          message: `Public runtime export "${exported.name}" must be documented in README.md or docs/*.md.`,
        });
      }
    }
  }

  return findings;
}

export async function checkArchitecture(root) {
  const files = (
    await Promise.all(SOURCE_ROOTS.map((directory) => filesIn(root, directory)))
  ).flat();
  const findings = [];
  const graph = new Map();
  const known = new Set(files);
  for (const file of files) {
    const inspected = inspectSource(file, await readFile(path.join(root, file), "utf8"));
    findings.push(...inspected.findings);
    graph.set(
      file,
      inspected.imports
        .filter((item) => item.startsWith("."))
        .map((item) =>
          path.posix.normalize(path.posix.join(path.posix.dirname(file), item)),
        )
        .filter((item) => known.has(item)),
    );
  }
  const completed = new Set();
  const active = new Set();
  function visit(file, trail) {
    if (active.has(file)) {
      findings.push({
        file,
        line: 1,
        rule: "import-cycle",
        message: [...trail.slice(trail.indexOf(file)), file].join(" -> "),
      });
      return;
    }
    if (completed.has(file)) {
      return;
    }
    active.add(file);
    for (const dependency of graph.get(file) ?? []) {
      visit(dependency, [...trail, file]);
    }
    active.delete(file);
    completed.add(file);
  }
  for (const file of files) {
    visit(file, []);
  }
  findings.push(...(await checkEntrypoints(root)), ...(await checkDocumentation(root)));
  return findings;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = await checkArchitecture(process.cwd());
  for (const finding of findings) {
    process.stderr.write(
      `${finding.file}:${String(finding.line)} [${finding.rule}] ${finding.message}\n`,
    );
  }
  if (findings.length > 0) {
    process.stderr.write(`${String(findings.length)} architecture violations.\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("Architecture checks passed.\n");
  }
}
